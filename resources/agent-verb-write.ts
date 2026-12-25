/**
 * agent-verb-write.ts — one ordinary Agent verb under the per-id write lock,
 * in a transaction the helper owns (flair#3489 slice 3). The request's
 * transaction commits after the handler returns, so a lock held in the handler
 * is free before the write lands; nothing smaller than an owned transaction
 * holds the key over the commit.
 *
 * The order, and why each step is here:
 *   1. One section per context at a time: a queue on the context, joined before
 *      the key. A call made inside a section of the same context throws — it
 *      would wait for itself or swap `ctx.transaction` under the open section —
 *      for any id; a call from outside waits for the section queued before it,
 *      which is what a collection PUT's elements, run together on one context,
 *      need.
 *   2. `withAgentWriteLock` on the id the write lands on: the fence, administrator
 *      priority, and the store's per-key lock, as the lanes have them.
 *   3. `withOwnedTransaction`, journalled. The row and its VERSION are read in
 *      that transaction, uncached: `super.get()` returns the record loaded
 *      before the handler ran, so every decision would be taken on a stale row.
 *      A read that fails refuses the write, 500 `stored_row_lookup_failed`.
 *   4. The verb's decision on that row, then its own write (`super.<verb>`, or
 *      `table.update` for the home stamp and the write-back).
 *   5. Exactly one staged Agent operation, on this id, its `commit` guarded: the
 *      staged write applies only to the row read in step 3 (presence, version
 *      and value), and only when it is newer than the entry stored there.
 *      Harper runs the operation once inside that write's call and again after a
 *      conflict, each time on the row it finds then; the guard checks every run.
 *      A removal (`removes`) has no guard: whatever is stored under the id may go.
 *   6. `commitMayHaveBegun` last: before it, a failure wrote nothing; after it,
 *      the outcome may be unknown, so the id is fenced.
 *   7. After settlement the stored row is read again, outside both
 *      transactions: still the row read in step 3 means the write was not
 *      applied (a known outcome, no fence). A removal succeeds only when the id is
 *      absent then; another row there answers the guard's 409.
 *   8. The key is held until the transaction has settled, on every path.
 *
 * What the verbs decide again under the key: whether a caller admitted as an
 * administrator from its own stored row, writing that row, is still an active
 * administrator, because the lock would otherwise change that outcome. If not,
 * a PATCH goes on as a non-administrator's (so a deactivated caller still stores
 * its other fields, but not `status`), and a PUT, a home stamp or a write-back is
 * refused 403. So is a DELETE, unless that row is gone by then: there is nothing
 * left to remove. Not decided again: the authority over another agent's row,
 * which is fixed at admission. Of two changes of the same field under the key,
 * the one that takes the key last stands, whichever request arrived first.
 *
 * Not covered: a writer that does not take the key (the operations API and the
 * verbs still to be converted), started before this write and committed after
 * it. Harper can then apply that write below this one, field by field. A
 * federation merge takes no key either; it checks the row at its own commit.
 *
 * The guard's own error is tested BEFORE the unknown-outcome branch. The lanes
 * in AgentAdminMutation.ts test it the other way round on purpose; copying
 * their block would turn this guard's 409 into a fence. Whoever merges the two
 * must decide that difference first.
 *
 * Census rule: a file that calls `withAgentWriteLock` calls no Agent verb,
 * except Agent.ts through this helper. No MQTT route resolves to Agent.patch;
 * PUT and DELETE are reached by retained publishes, so they throw this helper's
 * refusals, except PUT's own 404, which it returns (see Agent.put).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { WriteJournal } from "./write-journal.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { agentLockRefusal, markAgentWriteOutcomeUnknown, withAgentWriteLock } from "./agent-write-lock.js";
import { txnFault, txnPausePoint } from "./txn-pause-point.js";
import { storedRowLookupFailure } from "./originator-instance.js";
import { sameFullStoredRow } from "./write-back.js";

export interface AgentVerbWriteOptions {
  /** The resource's request context; an owned transaction hangs off it. */
  readonly context: any;
  /** `Agent.primaryStore`. */
  readonly store: any;
  /** The Agent table class; its `get` opens the owned transaction's read handle. */
  readonly table: any;
  /** The id the write lands on: the URL's, or the body's for an in-process PUT, stamp or write-back without one. */
  readonly id: string | number;
  /** Priority for the key: an admitted administrator or a trusted internal call. */
  readonly admin: boolean;
  /** The fence exemption: true only for an administrator's write that sets a known state. */
  readonly establishes: boolean;
  /** The verb removes the row, whatever its version: no commit guard, and success needs the id absent afterwards. */
  readonly removes?: boolean;
}

/** The row the helper read under the key; every decision input is taken from it. */
export interface AgentVerbRead {
  readonly present: boolean;
  readonly row: Record<string, any> | null;
  readonly version: string;
}

/** What the verb decided: to write (its own answer), or to refuse with a Response. */
export type AgentVerbDecision<T> =
  | { kind: "written"; value: T }
  | { kind: "refused"; response: Response };

export type AgentVerbResult<T> =
  | { kind: "done"; value: T }
  | { kind: "refusal"; response: Response };

/** One open section: its context, whether it is still open, and the section whose chain called it. */
interface SectionFrame {
  readonly context: any;
  live: boolean;
  readonly parent: SectionFrame | null;
}

/** The sections on the current call chain; a frame's `live` goes false when its section ends. */
const sectionChain = new AsyncLocalStorage<SectionFrame>();

/** The last section queued on a context: the next call waits for it, then takes the key. */
const sectionTurns = new WeakMap<object, Promise<void>>();

/** Is a section on this context open anywhere in the current call chain? For ANY id. */
function insideSectionOf(context: any): boolean {
  for (let frame: SectionFrame | undefined = sectionChain.getStore(); frame; frame = frame.parent ?? undefined) {
    if (frame.live && frame.context === context) return true;
  }
  return false;
}

/** The guard refused the write: 409, what is stored stands. */
class StoredRowChanged extends Error {
  constructor() {
    super("the stored row changed under the guard");
    this.name = "StoredRowChanged";
  }
}

/** The hold expired with writes staged: discard them and answer agent_busy. */
class ExpiredHold extends Error {
  constructor() {
    super("the agent write hold expired");
    this.name = "ExpiredHold";
  }
}

function jsonResponse(status: number, body: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * The stored entry as the helper reads it: presence, row and version (both
 * sides through String). A deleted row can leave an entry without a value; its
 * version is kept, so a row stored and deleted since the read is a change.
 */
function readOf(entry: any): AgentVerbRead {
  const present = entry != null && entry.value != null;
  return {
    present,
    row: present ? entry.value : null,
    version: entry?.version != null ? String(entry.version) : "",
  };
}

/**
 * Is this entry still the one read under the key: the same version and the
 * same value, or absent both times with the same version, if any? The value
 * counts too: Harper merges a write that started earlier into a newer row
 * without changing the row's version.
 */
function sameEntry(basis: AgentVerbRead, entry: any): boolean {
  const now = readOf(entry);
  return now.version === basis.version && sameFullStoredRow(now.row, basis.row);
}

/**
 * May a write of this version apply to this stored entry? Only when the entry is
 * still the one read under the key and is older than the write. Harper merges a
 * write below a newer row, and drops one below a newer deletion (an entry
 * without a value), both without an error. A version that is not a number cannot
 * be compared, so it does not apply.
 */
function applies(basis: AgentVerbRead, version: any, entry: any): boolean {
  return sameEntry(basis, entry) && Number.isFinite(version) && !(entry?.version >= version);
}

/**
 * Refuse the staged write unless it applies to the row read under the key.
 * Harper's `patch()` has already run the operation once when it returns, so that
 * run is checked here, with the version the journal recorded, and every later
 * run in the wrapper. The first run can be on a newer row: on Harper 5.4.6 a
 * request with `If-Match` gives up the transaction's read handle before it
 * writes.
 */
function guardCommit(staged: { operation: any; version?: number }, basis: AgentVerbRead): void {
  const { operation, version: firstVersion } = staged;
  const commit = operation.commit;
  if (typeof commit !== "function") throw new Error("agent verb write: the staged Agent operation has no commit");
  if (operation.saved === true && !applies(basis, firstVersion, operation.entry)) throw new StoredRowChanged();
  operation.commit = function guarded(this: any, version: unknown, entry: any, ...rest: any[]) {
    if (!applies(basis, version, entry)) throw new StoredRowChanged();
    return commit.apply(this, [version, entry, ...rest]);
  };
}

/**
 * Run one ordinary Agent verb under the id's key. `decide` receives the fresh
 * row and returns either the verb's own answer after its write,
 * or a Response to refuse with (nothing staged). Lock refusals, the guard's 409
 * and the two write-outcome errors are returned as a refusal Response; any
 * other error, Harper's own included, rejects.
 */
export async function writeAgentVerb<T>(
  options: AgentVerbWriteOptions,
  decide: (fresh: AgentVerbRead) => Promise<AgentVerbDecision<T>>,
): Promise<AgentVerbResult<T>> {
  const { context, store, id, admin, establishes, table } = options;
  if (context == null) throw new Error("agent verb write: a call without the resource's context would not join the owned transaction");
  if (insideSectionOf(context)) {
    throw new Error(`agent verb write: a section is already open on this context; refusing to nest one for id ${String(id)}`);
  }
  // Take a place in the queue BEFORE waiting: nobody waits for a turn while
  // holding the key. The tail is a promise that only resolves, on every path.
  const prior = sectionTurns.get(context) ?? Promise.resolve();
  let end!: () => void;
  const mine = new Promise<void>((resolve) => { end = resolve; });
  sectionTurns.set(context, mine);
  await prior;
  const frame: SectionFrame = { context, live: true, parent: sectionChain.getStore() ?? null };
  try {
    const outcome = await sectionChain.run(frame, () => withAgentWriteLock(store, id, (signal) => runVerb({ context, store, table, id, removes: options.removes === true, decide, signal }), {
      admin,
      establishes,
    }));
    if (outcome.kind !== "done") {
      return { kind: "refusal", response: agentLockRefusal(outcome) ?? jsonResponse(503, { error: "agent_write_unavailable" }) };
    }
    return outcome.value;
  } finally {
    frame.live = false;
    end();
  }
}

async function runVerb<T>(
  args: {
    context: any;
    store: any;
    table: any;
    id: string | number;
    removes: boolean;
    decide: (fresh: AgentVerbRead) => Promise<AgentVerbDecision<T>>;
    signal: AbortSignal;
  },
): Promise<AgentVerbResult<T>> {
  const { context, store, table, id, removes, decide, signal } = args;
  let commitMayHaveBegun = false;
  let basis: AgentVerbRead = { present: false, row: null, version: "" };
  try {
    const journal = new WriteJournal();
    const staged = await journal.run(() => withOwnedTransaction(context, async (c: any) => {
      // The transactional read of the row, uncached. The table read first only
      // gives the owned transaction its read handle (`txnForContext`); the
      // entry below is the authoritative read, with its version.
      try {
        if (txnFault("agent-verb-read")) throw new Error("test-only stored-row read failure");
        await table.get(id, c);
        basis = readOf(await store.getEntry(id, { transaction: c.transaction.getReadTxn(), uncachedRead: true }));
      } catch (error) {
        return { kind: "refused" as const, response: storedRowLookupFailure("Agent", error) };
      }
      // Test-only: under the key, after the read, before the decision.
      const readPause = txnPausePoint("agent-verb-after-read");
      if (readPause) await readPause;
      if (signal.aborted) return { kind: "expired" as const };
      const decision = await decide(basis);
      const staged = journal.entries.filter((entry) => entry?.operation?.store === store);
      if (decision.kind === "refused") {
        // Returning commits this transaction, with whatever was staged in it.
        if (staged.length > 0) throw new Error(`agent verb write: a refusal for id ${String(id)} staged ${staged.length} Agent operation(s)`);
        return decision;
      }
      if (signal.aborted) throw new ExpiredHold();
      // Exactly one staged Agent operation, on this id: a verb that staged
      // none, two, or one on another row must not answer success.
      if (staged.length !== 1 || staged[0].operation.key !== String(id)) {
        const keys = staged.map((entry) => String(entry.operation.key)).join(", ");
        throw new Error(`agent verb write: expected one staged Agent operation, for id ${String(id)}; found ${staged.length} (${keys})`);
      }
      if (!removes) guardCommit(staged[0], basis);
      // Test-only: the write is staged (and guarded); a competing write commits now.
      const guardPause = txnPausePoint("agent-verb-before-commit");
      if (guardPause) await guardPause;
      if (signal.aborted) throw new ExpiredHold();
      commitMayHaveBegun = true;
      return decision;
    }));
    if (staged.kind === "expired") return refusalOf<T>("agent_busy");
    if (staged.kind === "refused") return refusalOf<T>(staged.response);
    // The settlement check is uncached and outside both transactions.
    const settled = await store.getEntry(id, { uncachedRead: true });
    const removed = removes && !readOf(settled).present;
    if (!removed && sameEntry(basis, settled)) return refusalOf<T>("agent_write_not_applied");
    // The id is stored after a removal: another write put or kept a row there.
    if (removes && !removed) return refusalOf<T>("stored_row_changed");
    return { kind: "done", value: staged.value };
  } catch (error) {
    // The guard's 409 first — before it would be mistaken for a fence.
    if (error instanceof StoredRowChanged) return refusalOf<T>("stored_row_changed");
    if (error instanceof ExpiredHold) return refusalOf<T>("agent_busy");
    if (commitMayHaveBegun) {
      markAgentWriteOutcomeUnknown(id);
      return refusalOf<T>("write_outcome_unknown");
    }
    throw error;
  }
}

/** A refusal as this helper's result: a named error, or a Response already built. */
function refusalOf<T>(refusal: string | Response): AgentVerbResult<T> {
  if (typeof refusal !== "string") return { kind: "refusal", response: refusal };
  const status = refusal === "stored_row_changed" ? 409 : refusal === "agent_write_not_applied" ? 500 : 503;
  return { kind: "refusal", response: jsonResponse(status, { error: refusal }) };
}
