/**
 * agent-write-lock.ts — the per-Agent-id write serialization protocol
 * (flair#3489 slice 1). Every converted Agent writer runs under one key of
 * `Agent.primaryStore`'s lock, `["flair-agent-key-register", id]` — the key
 * registration already uses (resources/AgentKeyRegister.ts), so a converted
 * writer interlocks with registration from its first deploy. This helper was
 * introduced by slice 1; slice 2a's administrator status POST
 * (resources/AgentAdminMutation.ts) is the first converted production writer.
 * The Agent resource's own DELETE, PUT and PATCH are future conversions.
 *
 * A writer that cannot take the key within {@link AGENT_LOCK_ATTEMPTS}
 * attempts spaced {@link AGENT_LOCK_WAIT_MS} ms is refused `busy` and runs
 * nothing. A store with no lock answers `unavailable` and runs nothing. There
 * is no unlocked fallback on any path.
 *
 * Administrator pre-emption: a non-admin principal may PATCH its own row
 * without a rate limit, so it could keep an id's key contended. While an
 * `admin` acquisition of an id is waiting, every non-admin attempt on that id
 * — including attempts already in their retry loop — answers `busy` at its
 * next attempt instead of trying the lock. The mark clears when the
 * administrator acquires the key or gives up. `admin` must come from the
 * request's authenticated admission, never from the body or the stored row.
 *
 * Hold limit: the callback receives an `AbortSignal` that fires
 * {@link AGENT_LOCK_HOLD_LIMIT_MS} after admission, strictly under the waiters'
 * budget. The helper never releases the key while the callback is still
 * running; on an overrun it logs the id and elapsed time.
 *
 * Outcome fence: an id whose last owned write settled with an unresolved
 * outcome refuses every acquisition (`outcome_unknown`, nothing runs) except
 * one with `admin: true` and `establishes: true` — an administrator's DELETE,
 * existing-row-only PUT, `status` PATCH or the `recheck` command — which
 * proceeds and decides from a fresh committed read under the lock. The
 * exemption never clears the fence: only {@link clearAgentWriteOutcomeFence},
 * called by the administrator `recheck` command
 * (resources/AgentAdminMutation.ts) after a strict-id read under the lock,
 * clears it.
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
/** The callback's hold limit, strictly under the 2000 ms waiters' budget. */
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
 * Clear `id`'s outcome-unknown marker (flair#3489 R4): the administrator
 * `recheck` command's clear path, called after a strict-id read under the lock.
 * Nothing else in production clears a fence.
 */
export function clearAgentWriteOutcomeFence(id: string | number): void {
  outcomeUnknown.delete(String(id));
}

/** TEST-ONLY: forget the marker for `id`; production clears it through
 *  {@link clearAgentWriteOutcomeFence} (`flair principal recheck`). */
export function resetAgentWriteOutcomeUnknownForTest(id: string | number): void {
  outcomeUnknown.delete(String(id));
}

/** The administrator acquisitions currently waiting, by id (module state). */
const adminWaiting = new Map<string, number>();

/** The ids held in the current async call chain, for the re-entrancy check. */
const heldIds = new AsyncLocalStorage<ReadonlySet<string>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` while holding `agentLockKey(id)`. `fn` receives the hold-limit
 * `AbortSignal`; the key is released only after `fn` settles. Returns `done`,
 * `busy`, `unavailable` or `outcome_unknown`; `fn` runs only for `done`.
 */
export async function withAgentWriteLock<T>(
  store: unknown,
  id: string | number,
  fn: (signal: AbortSignal) => Promise<T>,
  options: AgentWriteLockOptions = {},
): Promise<AgentLockOutcome<T>> {
  const idText = String(id);
  if (heldIds.getStore()?.has(idText)) {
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

/** Run `fn` with the hold-limit signal, logging an overrun by id and elapsed time. */
async function runUnderHoldLimit<T>(
  id: string,
  fn: (signal: AbortSignal) => Promise<T>,
  admitted?: Promise<void>,
): Promise<T> {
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
    return await heldIds.run(new Set([...(heldIds.getStore() ?? []), id]), () => fn(controller.signal));
  } finally {
    clearTimeout(timer);
    if (performance.now() - startedAt > AGENT_LOCK_HOLD_LIMIT_MS) logHold();
  }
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
