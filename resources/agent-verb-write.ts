/**
 * agent-verb-write.ts — one ordinary Agent verb under the per-id write lock,
 * in a transaction the helper owns (flair#3489 slice 3 part 1). The request's
 * transaction commits after the handler returns, so a lock held in the handler
 * is free before the write lands; nothing smaller than an owned transaction
 * holds the key over the commit.
 *
 * The order, and why each step is here:
 *   1. One section per context at a time: a marker on the context, taken before
 *      the key. A second call while one is open throws — it would wait for
 *      itself or swap `ctx.transaction` under the open section.
 *   2. `withAgentWriteLock` on the URL-bound id: the fence, administrator
 *      priority, and the store's per-key lock, as the lanes have them.
 *   3. `withOwnedTransaction`, journalled. The row and its VERSION are read in
 *      that transaction, uncached: `super.get()` returns the record loaded
 *      before the handler ran, so every decision would be taken on a stale row.
 *   4. The verb's decision on that row, then its own `super.<verb>` write.
 *   5. Exactly one staged Agent operation for the id, its `commit` guarded: the
 *      staged write applies only to the presence and version read in step 3.
 *      The guard is checked on every call of the wrapper, because Harper runs a
 *      staged operation again on the row it finds after a conflict.
 *   6. `commitMayHaveBegun` last: before it, a failure wrote nothing; after it,
 *      the outcome may be unknown, so the id is fenced.
 *   7. After settlement the stored version is read again, outside both
 *      transactions: still the version read in step 3 means the write was not
 *      applied (a known outcome, no fence).
 *   8. The key is held until the transaction has settled, on every path.
 *
 * The guard's own error is tested BEFORE the unknown-outcome branch. The lanes
 * in AgentAdminMutation.ts test it the other way round on purpose; copying
 * their block would turn this guard's 409 into a fence. The two may be merged
 * only after 2c-iii, and that difference must be decided then.
 *
 * Census rule (P22): a file that calls `withAgentWriteLock` calls no Agent verb,
 * except Agent.ts through this helper. No MQTT route resolves to Agent.patch
 * today; PATCH returns its refusals, so such a route would confirm a refused
 * message.
 */
import { WriteJournal } from "./write-journal.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { agentLockRefusal, markAgentWriteOutcomeUnknown, withAgentWriteLock } from "./agent-write-lock.js";
import { txnPausePoint } from "./txn-pause-point.js";

export interface AgentVerbWriteOptions {
  /** The resource's request context; an owned transaction hangs off it. */
  readonly context: any;
  /** `Agent.primaryStore`. */
  readonly store: any;
  /** The Agent table class; its `get` opens the owned transaction's read handle. */
  readonly table: any;
  /** The URL-bound id of the resource; the caller refuses a write without one. */
  readonly id: string | number;
  /** The admission's `admin` — from the request's authenticated admission only. */
  readonly admin: boolean;
  /** True only for a write that sets a known state (the fence exemption). */
  readonly establishes: boolean;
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

/** Marks a context with an open helper section (P11); a Symbol, so no body can set it. */
const SECTION = Symbol("flair.agentVerbSection");

/** The row changed under the guard: 409, the other write stands. */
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

/** The stored entry as the helper reads it: presence, row and version (both sides through String). */
function readOf(entry: any): AgentVerbRead {
  const present = entry != null && entry.value != null;
  return {
    present,
    row: present ? entry.value : null,
    version: present ? String(entry.version) : "",
  };
}

/** Does the base entry Harper is committing onto still match the one read under the key? */
function sameStoredRow(basis: AgentVerbRead, entry: any): boolean {
  const present = entry != null && entry.value != null;
  if (present !== basis.present) return false;
  return !present || String(entry.version) === basis.version;
}

/** Refuse the staged write unless it applies to the presence and version read under the key. */
function guardCommit(operation: any, basis: AgentVerbRead): void {
  const commit = operation.commit;
  if (typeof commit !== "function") throw new Error("agent verb write: the staged Agent operation has no commit");
  operation.commit = function guarded(this: any, version: unknown, entry: any, ...rest: any[]) {
    if (!sameStoredRow(basis, entry)) throw new StoredRowChanged();
    return commit.apply(this, [version, entry, ...rest]);
  };
}

/**
 * Run one ordinary Agent verb under the id's key. `decide` receives the fresh
 * row and returns either the verb's own answer after its `super.<verb>` write,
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
  if (context[SECTION] === true) {
    throw new Error(`agent verb write: a section is already open on this context; refusing to nest one for id ${String(id)}`);
  }
  context[SECTION] = true;
  try {
    const outcome = await withAgentWriteLock(store, id, (signal) => runVerb({ context, store, table, id, decide, signal }), {
      admin,
      establishes,
    });
    if (outcome.kind !== "done") {
      return { kind: "refusal", response: agentLockRefusal(outcome) ?? jsonResponse(503, { error: "agent_write_unavailable" }) };
    }
    return outcome.value;
  } finally {
    delete context[SECTION];
  }
}

async function runVerb<T>(
  args: {
    context: any;
    store: any;
    table: any;
    id: string | number;
    decide: (fresh: AgentVerbRead) => Promise<AgentVerbDecision<T>>;
    signal: AbortSignal;
  },
): Promise<AgentVerbResult<T>> {
  const { context, store, table, id, decide, signal } = args;
  let commitMayHaveBegun = false;
  let basis: AgentVerbRead = { present: false, row: null, version: "" };
  try {
    const journal = new WriteJournal();
    const staged = await journal.run(() => withOwnedTransaction(context, async (c: any) => {
      // The transactional read of the row, uncached. The table read first only
      // gives the owned transaction its read handle (`txnForContext`); the
      // entry below is the authoritative read, with its version.
      await table.get(id, c);
      const entry = await store.getEntry(id, { transaction: c.transaction.getReadTxn(), uncachedRead: true });
      basis = readOf(entry);
      // Test-only: under the key, after the read, before the decision.
      const readPause = txnPausePoint("agent-verb-after-read");
      if (readPause) await readPause;
      if (signal.aborted) return { kind: "expired" as const };
      const decision = await decide(basis);
      if (decision.kind === "refused") return decision;
      if (signal.aborted) throw new ExpiredHold();
      // Exactly one staged Agent operation for this id, before the commit the
      // journal has not applied yet: a verb that staged nothing, or something
      // else, must not answer success.
      const staged = journal.entries.filter((entry) => entry?.operation?.store === store && entry.operation.key === String(id));
      if (staged.length !== 1) {
        throw new Error(`agent verb write: expected one staged Agent operation for id ${String(id)}, found ${staged.length}`);
      }
      guardCommit(staged[0].operation, basis);
      // Test-only: the staged write is guarded; a competing write commits now.
      const guardPause = txnPausePoint("agent-verb-before-commit");
      if (guardPause) await guardPause;
      if (signal.aborted) throw new ExpiredHold();
      commitMayHaveBegun = true;
      return decision;
    }));
    if (staged.kind === "expired") return refusalOf<T>("agent_busy");
    if (staged.kind === "refused") return refusalOf<T>(staged.response);
    // P15: the confirmation read is uncached and outside both transactions.
    const settled = readOf(await store.getEntry(id, { uncachedRead: true }));
    if (settled.present === basis.present && settled.version === basis.version) return refusalOf<T>("agent_write_not_applied");
    return { kind: "done", value: staged.value };
  } catch (error) {
    // P14: the guard's 409 first — before it would be mistaken for a fence.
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
