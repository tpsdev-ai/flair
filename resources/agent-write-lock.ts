/**
 * agent-write-lock.ts — the per-Agent-id write serialization protocol
 * (flair#3489 slice 1). Every converted Agent writer runs under one key of
 * `Agent.primaryStore`'s lock, `["flair-agent-key-register", id]` — the key
 * registration already uses (resources/AgentKeyRegister.ts), so a converted
 * writer interlocks with registration from its first deploy. This slice adds
 * the helper, its admission markers and the writer census. Its callers are
 * `AgentAdminMutation.post` and, through resources/agent-verb-write.ts, the
 * Agent resource's PATCH, PUT, home stamp and principal write-back; the
 * remaining writers are deferred.
 *
 * Evaluation order: a call on an id its own async call chain already holds
 * throws first (re-entrancy, below). Otherwise each attempt checks the outcome
 * fence (`outcome_unknown`), then administrator priority (`busy` for a
 * non-admin while an administrator waits on the id), then the store: a store
 * with no lock answers `unavailable`, and a held key is retried
 * {@link AGENT_LOCK_WAIT_MS} ms later, answering `busy` after
 * {@link AGENT_LOCK_ATTEMPTS} attempts. The callback runs only once the key is
 * held; no refusal runs it, and there is no unlocked fallback.
 *
 * Administrator pre-emption: a non-admin principal may PATCH its own row
 * without a rate limit, so it could keep an id's key contended. While an
 * `admin` acquisition of an id is waiting, every non-admin attempt on that id
 * — including attempts already in their retry loop — answers `busy` at its
 * next attempt instead of trying the lock. In the order above the fence comes
 * first: on a fenced id a non-admin attempt answers `outcome_unknown`, even
 * while an administrator waits. So an immediate `agent_busy` shows a
 * non-administrator that an administrator waits on its own id; accepted. The
 * mark clears when the administrator acquires the key or gives up. `admin` must
 * come from the request's authenticated admission or a trusted internal call,
 * never from the body or the stored row.
 *
 * Hold limit: the callback receives an `AbortSignal` whose timer is set for
 * {@link AGENT_LOCK_HOLD_LIMIT_MS} after admission, strictly under the waiters'
 * budget. The timer fires only when the event loop gets a turn; a callback
 * that settles past the limit before it fires has the signal aborted at
 * settlement, before the key is released. The helper never releases the key
 * while the callback is still running; on an overrun it logs the id and
 * elapsed time.
 *
 * Outcome fence: an id whose last owned write settled with an unresolved
 * outcome refuses every write made through `withAgentWriteLock`
 * (`outcome_unknown`, nothing runs) except one with `admin: true` and
 * `establishes: true` — an administrator's DELETE, existing-row-only PUT or
 * `status` PATCH. The exemption passes the fence check alone: that call still
 * has to acquire the key (an unavailable or held store refuses it as above),
 * and its callback runs only then; that caller decides from its own fresh
 * committed read under the lock. The exemption never clears the fence.
 * Registration takes the key through `withKeyLock` directly, so it does not
 * consult the fence; it joins the fence when slice 3 converts it.
 *
 * Re-entrancy: acquiring an id already held in the same async call chain
 * throws (AsyncLocalStorage of held ids); it never waits on itself and never
 * proceeds unlocked.
 *
 * The fence and the pre-emption marks are module state: one copy per Harper
 * worker thread. That covers the whole instance only in the supported
 * single-worker mode (resources/multi-worker-guard.ts, flair#2059); under the
 * `FLAIR_MULTI_WORKER_UNSAFE=1` opt-in one worker does not see another's marks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { withKeyLock } from "./key-lock.js";
import { txnPausePoint } from "./txn-pause-point.js";

/** Registration's existing key namespace; do not change it. */
export const AGENT_LOCK_NAMESPACE = "flair-agent-key-register";
/** The waiter budget: {@link AGENT_LOCK_ATTEMPTS} attempts, {@link AGENT_LOCK_WAIT_MS} ms apart. */
export const AGENT_LOCK_ATTEMPTS = 200;
export const AGENT_LOCK_WAIT_MS = 10;
/** The callback's hold limit, strictly under the waiters' 1990 ms of spacing ((attempts - 1) * wait). */
export const AGENT_LOCK_HOLD_LIMIT_MS = 1500;

/** The `["flair-agent-key-register", id]` lock key for one Agent id. */
export function agentLockKey(id: string | number): string[] {
  return [AGENT_LOCK_NAMESPACE, String(id)];
}

export type AgentLockOutcome<T> =
  | { kind: "done"; value: T }
  | { kind: "busy" }
  | { kind: "unavailable" }
  | { kind: "outcome_unknown" };

export interface AgentWriteLockOptions {
  /** True only for an administrator-authorized request (from its admission). */
  readonly admin?: boolean;
  /** True only for a write that sets a known state. */
  readonly establishes?: boolean;
  /** Test-only retry budget; production callers omit both. */
  readonly attempts?: number;
  readonly waitMs?: number;
}

/** Per-id unknown-outcome markers. Module state: one set per worker thread. */
const outcomeUnknown = new Set<string>();

/** Record that `id`'s last owned write settled with an unknown outcome. */
export function markAgentWriteOutcomeUnknown(id: string | number): void {
  outcomeUnknown.add(String(id));
}

/** Is `id` marked outcome-unknown? */
export function agentWriteOutcomeUnknown(id: string | number): boolean {
  return outcomeUnknown.has(String(id));
}

/**
 * Clear the marker for `id`. Its one production caller is the administrator
 * `recheck` command, after a read under the lock of an object whose `id` is the
 * requested id; that read establishes nothing wider about the row.
 */
export function clearAgentWriteOutcomeFence(id: string | number): void {
  outcomeUnknown.delete(String(id));
}

/** TEST-ONLY: forget the marker for `id` without the recheck precondition. */
export function resetAgentWriteOutcomeUnknownForTest(id: string | number): void {
  outcomeUnknown.delete(String(id));
}

/** The administrator acquisitions currently waiting, by id (module state). */
const adminWaiting = new Map<string, number>();

/** One owned hold of an id; `live` turns false when its callback settles. */
interface HeldToken {
  readonly id: string;
  live: boolean;
}

/** The holds of the current async call chain, for the re-entrancy check. */
const heldIds = new AsyncLocalStorage<readonly HeldToken[]>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` while holding `agentLockKey(id)`. `fn` receives the hold-limit
 * `AbortSignal`; the key is released only after `fn` settles. Returns `done`,
 * `busy`, `unavailable` or `outcome_unknown`; the three refusals never invoke
 * `fn`. A callback that throws rejects the call instead of returning `done`.
 */
export async function withAgentWriteLock<T>(
  store: unknown,
  id: string | number,
  fn: (signal: AbortSignal) => Promise<T>,
  options: AgentWriteLockOptions = {},
): Promise<AgentLockOutcome<T>> {
  const idText = String(id);
  if (heldIds.getStore()?.some((held) => held.live && held.id === idText)) {
    throw new Error(`agent write lock re-entered for id ${idText}`);
  }
  const admin = options.admin === true;
  const establishes = options.establishes === true;
  const attempts = options.attempts ?? AGENT_LOCK_ATTEMPTS;
  const waitMs = options.waitMs ?? AGENT_LOCK_WAIT_MS;
  let adminMarked = false;
  const markAdminWaiting = () => {
    if (admin && !adminMarked) {
      adminMarked = true;
      adminWaiting.set(idText, (adminWaiting.get(idText) ?? 0) + 1);
    }
  };
  const clearAdminWaiting = () => {
    if (!adminMarked) return;
    adminMarked = false;
    const left = (adminWaiting.get(idText) ?? 1) - 1;
    if (left > 0) adminWaiting.set(idText, left);
    else adminWaiting.delete(idText);
  };
  markAdminWaiting();
  try {
    // Test-only admission markers: inert unless the fault-injection env is "1".
    const arrived = txnPausePoint("agent-lock-arrived");
    if (arrived) await arrived;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (agentWriteOutcomeUnknown(idText) && !(admin && establishes)) return { kind: "outcome_unknown" };
      if (!admin && (adminWaiting.get(idText) ?? 0) > 0) return { kind: "busy" };
      const result = await withKeyLock(store, agentLockKey(idText), async () => {
        clearAdminWaiting();
        return runUnderHoldLimit(idText, fn, txnPausePoint("agent-lock-admitted"));
      }, 1, 0);
      if (result.kind === "unavailable") return { kind: "unavailable" };
      if (result.kind === "done") return { kind: "done", value: result.value };
      if (attempt + 1 < attempts && waitMs > 0) await sleep(waitMs);
    }
    return { kind: "busy" };
  } finally {
    clearAdminWaiting();
  }
}

/**
 * Run `fn` with the hold-limit signal, logging an overrun by id and elapsed time.
 * The ownership token is in the async context before the timer is created, so
 * the timer and the signal's listeners run as owners; it goes dead when `fn`
 * settles, so a descendant that outlives the hold no longer counts as an owner.
 */
async function runUnderHoldLimit<T>(
  id: string,
  fn: (signal: AbortSignal) => Promise<T>,
  admitted?: Promise<void>,
): Promise<T> {
  const token: HeldToken = { id, live: true };
  return heldIds.run([...(heldIds.getStore() ?? []), token], async () => {
    const controller = new AbortController();
    const startedAt = performance.now();
    let logged = false;
    const logHold = () => {
      if (logged) return;
      logged = true;
      console.warn(`[agent-write-lock] hold exceeded ${AGENT_LOCK_HOLD_LIMIT_MS}ms: id=${id} elapsed=${Math.round(performance.now() - startedAt)}ms`);
    };
    const timer = setTimeout(() => {
      controller.abort();
      logHold();
    }, AGENT_LOCK_HOLD_LIMIT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      if (admitted) await admitted;
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
      if (performance.now() - startedAt >= AGENT_LOCK_HOLD_LIMIT_MS) {
        // The timer needs an event-loop turn to fire; a callback that held the
        // loop past the limit settles first, so abort here, while still the owner.
        if (!controller.signal.aborted) controller.abort();
        logHold();
      }
      token.live = false;
    }
  });
}

function refusal(status: number, body: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Map a lock outcome to the refusal body later slices return, or `null` when the verb ran. */
export function agentLockRefusal(outcome: AgentLockOutcome<unknown>): Response | null {
  if (outcome.kind === "busy") return refusal(503, { error: "agent_busy" });
  if (outcome.kind === "unavailable") return refusal(503, { error: "agent_lock_unavailable" });
  if (outcome.kind === "outcome_unknown") return refusal(503, { error: "write_outcome_unknown" });
  return null;
}
