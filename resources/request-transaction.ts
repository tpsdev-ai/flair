import { currentWriteJournal } from "./write-journal-context.js";
/**
 * request-transaction.ts — one shared write scope for the host-pointer path
 * (flair#1940 slice 1). A Memory row and its `MemoryHostSource` pointer row
 * must commit together or not at all. When a request carries an open,
 * joinable transaction, both writes join it (the request owns commit). When it
 * does NOT — an internal caller with no request context, e.g. a direct
 * `new Memory().post(...)` — the Memory write would otherwise commit
 * immediately on its own and a failed pointer write would leave a row without
 * its pointer. {@link withSharedWriteTransaction} creates that missing
 * transaction with Harper's `transaction(ctx, cb)` (dist/resources/
 * transaction.js), which creates one when absent and owns its commit/abort.
 * If Harper's transaction function is NOT available, this THROWS — an unwrapped
 * write could commit the Memory row before its pointer write fails, which A7
 * forbids. There is no silent fallback.
 *
 * Pinned by test/unit/memory-host-source.test.ts (r20-atomic) for the owned
 * transaction the context-less path needs, and by
 * test/unit/host-pointer-round7.test.ts (tx1) for the throw — each fails if the
 * branch it names is removed.
 */

/** Harper's own `isJoinableScope` (DatabaseTransaction.ts): OPEN and not a
 *  self-committing link. A context with no such transaction needs one. */
export function isJoinableTransaction(ctx: any): boolean {
  const t = ctx?.transaction;
  return !!t && t.open === 1 && !t.saveCommits;
}

/** The `transaction` helper Harper assigns onto the GLOBAL at load
 *  (`global.transaction`). Read from the global so it is robust to the
 *  shared-process `mock.module` race; the unit mock sets the same global. */
function harperTransaction(): ((ctx: any, cb: (txn: any) => any) => any) | undefined {
  const g = (globalThis as any)?.transaction;
  return typeof g === "function" ? g : undefined;
}

/**
 * Run `fn` so every write it performs shares ONE transaction, and hand `fn` the
 * context object the writes must be given. If `ctx` already carries a JOINABLE
 * (OPEN, not self-committing) transaction, `fn` joins it — the request owns
 * commit/abort. A CLOSED transaction left on the chain by a drained generator
 * is NOT joined (that is the detached-transaction discipline in
 * table-helpers.ts); a fresh, owned transaction is created instead. Otherwise
 * Harper creates and owns a transaction around `fn` — which is what makes an
 * internal, context-less caller atomic. When Harper's transaction function is
 * unavailable this THROWS (no unwrapped fallback).
 *
 * Pinned by test/unit/memory-host-source.test.ts (r20-atomic) — the owned
 * branch for a context-less internal create — and by
 * test/unit/host-pointer-round7.test.ts (tx1) — the missing-function throw.
 */
export async function withSharedWriteTransaction<T>(ctx: any, fn: (shared: any) => Promise<T>): Promise<T> {
  const shared = ctx ?? {};
  if (isJoinableTransaction(shared)) return fn(shared);
  const txn = harperTransaction();
  if (!txn) {
    throw new Error(
      "flair: Harper's transaction() is unavailable — refusing to run a Memory/pointer write unwrapped (A7: no silent loss)",
    );
  }
  const journal = currentWriteJournal();
  if (!journal) return (await txn(shared, () => fn(shared))) as T;
  return journal.transaction(shared, (capture, complete) => txn(shared, async () => {
    capture();
    const result = await fn(shared);
    journal.assertCoverage();
    complete();
    return result;
  }));
}

/**
 * Run `fn` in a transaction this call OWNS even when `ctx` already carries an
 * open request transaction. Used for a batch operation (the MemoryMaintenance
 * expiry/archive arms and the orphan sweep) where one item's failure must abort
 * only THAT item, not the whole request. The request transaction is detached
 * for `fn` (a fresh, owned one is created) and restored afterwards; the owned
 * transaction commits or aborts when `fn` settles.
 */
export async function withOwnedTransaction<T>(ctx: any, fn: (shared: any) => Promise<T>): Promise<T> {
  if (!ctx) return withSharedWriteTransaction(ctx, fn);
  const saved = ctx.transaction;
  ctx.transaction = undefined;
  try {
    return await withSharedWriteTransaction(ctx, fn);
  } finally {
    ctx.transaction = saved;
  }
}

/** Marks a transaction {@link keepStartTime} already stamped, so a second call
 *  refuses instead of re-stamping. A Symbol, so no request body can set it. */
const START_TIME_KEPT = Symbol("flair.transactionStartTimeKept");

/** The named refusal {@link keepStartTime} throws: no usable read time, a
 *  transaction that already holds a staged write, or a second call. */
export class StartTimeRefused extends Error {
  constructor(reason: string) {
    super(`flair: refusing to keep the transaction start time — ${reason}`);
    this.name = "StartTimeRefused";
  }
}

/**
 * Give an OWNED transaction's writes the start time of its read handle: set
 * the transaction's timestamp to it, and return it. This is the handle's START
 * TIME, not the version of the row it read. Harper 5.4.x can otherwise give a
 * transaction a fresh version once its timestamp floor has passed the read
 * handle's time, above a write committed in between; the elapsed time alone
 * does not prove that it did (flair#3491, flair#3520). Call it right after the
 * transaction's first read, and only in a transaction the call site OWNS
 * ({@link withOwnedTransaction}): an error that leaves the owning callback
 * aborts that transaction.
 *
 * On Harper 5.4.6's local RocksDB write path two mechanisms carry it, by
 * function name: `DatabaseTransaction.save()` stores a write at an explicit
 * `this.timestamp` instead of minting one, and `originClosedFloor`'s
 * `reserve()` keeps a fresh log key beside that value, so the write keeps its
 * version and takes its own log key.
 *
 * What this does not cover: a writer that started earlier, keeps its older
 * version and commits after our last check can still be overwritten, including
 * by the OrgEvent sweep, as on Harper 5.3.6. A call site that must not do that
 * also calls guardStagedWrite (resources/staged-write-guard.ts); the Memory
 * PUT and PATCH and the skill version writer do not, and Harper 5.3.6 has the
 * same window there.
 * Request-owned transactions are not changed here.
 *
 * Throws {@link StartTimeRefused} when the context has no transaction with
 * `getReadTxn`, and when the read time is not a positive finite number (Harper
 * ignores 0 or NaN, which brings the defect back silently). It also refuses, as
 * a precaution, a transaction that already holds a staged write, and a second
 * call.
 */
export function keepStartTime(c: any): number {
  const transaction = c?.transaction;
  if (!transaction || typeof transaction.getReadTxn !== "function") {
    throw new StartTimeRefused("the context has no transaction with getReadTxn");
  }
  if (transaction[START_TIME_KEPT] === true) {
    throw new StartTimeRefused("the transaction was already given a start time by this function");
  }
  const writes = transaction.writes;
  if ((Array.isArray(writes) && writes.length > 0) || transaction.hasPendingWrites?.() === true) {
    throw new StartTimeRefused("the transaction already holds a staged write");
  }
  const start = transaction.getReadTxn()?.getTimestamp?.();
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) {
    throw new StartTimeRefused(`the read transaction has no usable start time (${String(start)})`);
  }
  transaction.timestamp = start;
  transaction[START_TIME_KEPT] = true;
  return start;
}

/** Marks a request context whose writes run at the same time (the elements of
 *  a list PUT): its `transaction` can be another element's, so those writes
 *  keep the time Harper gives them. A Symbol, so no request body can set it. */
export const CONCURRENT_WRITES = Symbol("flair.concurrentWrites");

/** Marks a context whose OPEN write transaction belongs to an in-process
 *  caller that composes a Memory write into it. A Symbol, so no request body
 *  or header can set it. */
const COMPOSED_WRITE = Symbol("flair.composedMemoryWrite");

/**
 * Run `fn` in a shared write transaction ({@link withSharedWriteTransaction})
 * and mark `shared` for the duration, so `Memory.put()` JOINS this transaction
 * instead of owning one (flair#2478 slice 1, part 1). The caller owns the
 * commit: its own writes in `fn` commit or abort with the Memory row. Manual
 * promotion uses it, so its Memory write and verdict stamp stay one
 * transaction (flair#2354). The per-id write lock orders the put's read and
 * decision against other owner PUT/PATCH writers of that id, but this
 * transaction commits after the lock is released, so its commit is not
 * serialized with theirs; writers that take no lock are not serialized at all.
 */
export async function withComposedWriteTransaction<T>(ctx: any, fn: (shared: any) => Promise<T>): Promise<T> {
  return withSharedWriteTransaction(ctx, async (shared) => {
    const had = Object.prototype.hasOwnProperty.call(shared, COMPOSED_WRITE);
    const prior = shared[COMPOSED_WRITE];
    shared[COMPOSED_WRITE] = true;
    try {
      return await fn(shared);
    } finally {
      if (had) shared[COMPOSED_WRITE] = prior;
      else delete shared[COMPOSED_WRITE];
    }
  });
}

/** Is `ctx` inside {@link withComposedWriteTransaction} with its transaction still open? */
export function composesCallerWrite(ctx: any): boolean {
  return !!ctx && ctx[COMPOSED_WRITE] === true && isJoinableTransaction(ctx);
}
