/**
 * AgentAdminMutation.ts — POST /AgentAdminMutation (flair#3489 slice 2a).
 *
 * One administrator command resource for the Agent row's administrator fields.
 * Its status and promotion writes run under slice 1's per-Agent write lock
 * (resources/agent-write-lock.ts) instead of the operations API's unserialized
 * table write; that serialization covers this resource's writes, not every
 * Agent writer. A standalone CUSTOM Resource (like resources/AgentKeyRegister.ts):
 * `allowCreate()` is permissive and the handler decides, so credential
 * evidence, an upstream principal-policy refusal and the resolver's verdict
 * decide the answer: a verified non-administrator gets 403, a caller without
 * an accepted credential scheme gets 401 even when Harper authenticated it,
 * and a policy refusal is returned as-is.
 *
 * Commands are closed JSON objects; exactly one op per request:
 *   {"op":"status","id":"alice","status":"deactivated"}    — lifecycle
 *   {"op":"promote","id":"alice","defaultTrustTier":"endorsed"} — trust tier
 *   {"op":"recheck","id":"alice"}                          — clear the fence
 *
 * `status` applies no stored-kind refusal; only `promote` checks the stored
 * kind. That matches the CLI's existing status path, so an administrator can
 * still deactivate a dormant or malformed row.
 *
 * `recheck` writes no Agent row: it reads the row under the lock and clears an
 * outcome-unknown fence (R4), a marker in one worker's memory
 * (resources/agent-write-lock.ts); signed authentication may record a replay
 * nonce. An ordinary refusal carries `error` alone, an unknown outcome carries
 * `error` and `remedy`, and a principal-policy refusal carries `error` and
 * `message`, plus `Retry-After` when its read failed.
 *
 * ADMISSION DEPENDENCY (flair#3489 R2): the credential-evidence check is
 * presence-only, and the super_user branch trusts
 * `user.role.permission.super_user` only when a credential header is present
 * (resources/agent-auth.ts); Harper's authorization-header branch runs ahead of
 * its ambient local elevation in both inspected versions. A request with no
 * credential header is refused here before that resolution. The shipped
 * config.yaml must set `authentication.authorizeLocal: false`; the handler's
 * own header check runs independently of that setting, and a unit test parses
 * the shipped config.yaml and fails if the value is not `false`.
 */
import { Resource, databases } from "harper";
import { resolveAgentAuth } from "./agent-auth.js";
import { admitPrincipalWrite } from "./agent-status-guard.js";
import { policyDecisionOrAnswer } from "./principal-policy.js";
import { AGENT_ID_STRING_REMEDY, isValidAgentId, isUnsafeAgentIdWireValue } from "../src/lib/agent-id-rule.js";
import { storedAgentKindRefusal } from "../src/lib/principal-kind.js";
import { adminCommandAdmission } from "../src/lib/agent-admin-admission.js";
import { CommittedRowChanged, committedShowsFields, confirmCommittedRow, sameFullStoredRow } from "./write-back.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { WriteJournal } from "./write-journal.js";
import { soleAgentEntry } from "./write-journal-confirmation.js";
import { txnPausePoint } from "./txn-pause-point.js";
import {
  agentLockRefusal,
  agentWriteOutcomeUnknown,
  clearAgentWriteOutcomeFence,
  markAgentWriteOutcomeUnknown,
  withAgentWriteLock,
  type AgentLockOutcome,
} from "./agent-write-lock.js";

/** The remedy every write_outcome_unknown refusal from this resource carries (R4). */
const WRITE_OUTCOME_REMEDY =
  `inspect the principal's state, then send an authenticated POST /AgentAdminMutation {"op":"recheck","id":"<id>"} to the worker that answered`;

const STATUS_VALUES = ["active", "deactivated"] as const;
const TIER_VALUES = ["endorsed", "corroborated", "unverified"] as const;

type StatusValue = (typeof STATUS_VALUES)[number];
type TierValue = (typeof TIER_VALUES)[number];

type ParsedCommand =
  | { readonly op: "status"; readonly id: string; readonly status: StatusValue }
  | { readonly op: "promote"; readonly id: string; readonly tier: TierValue }
  | { readonly op: "recheck"; readonly id: string };

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * A code-only refusal body. A lock's unknown outcome carries the recheck
 * remedy instead, and a principal-policy refusal carries `error` and
 * `message` (plus `Retry-After` when the read failed).
 */
function refusal(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_HEADERS });
}

/** A write_outcome_unknown refusal: the code plus the recheck remedy (R4). */
function unknownOutcomeRefusal(): Response {
  return new Response(JSON.stringify({ error: "write_outcome_unknown", remedy: WRITE_OUTCOME_REMEDY }), {
    status: 503,
    headers: JSON_HEADERS,
  });
}

/** The acquisition failure for a lock outcome, with this resource's unknown-outcome body. */
function lockRefusal(outcome: AgentLockOutcome<unknown>): Response | null {
  if (outcome.kind === "outcome_unknown") return unknownOutcomeRefusal();
  return agentLockRefusal(outcome);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** Thrown when the hold-limit signal has fired at a check: the command aborts.
 *  The signal can fire before a transaction opens. */
class HoldLimitAborted extends Error {
  constructor() {
    super("the Agent write lock hold limit expired; the command aborted");
    this.name = "HoldLimitAborted";
  }
}

/** Thrown when a row read cannot be trusted as the requested row. */
class LookupFailed extends Error {
  constructor() {
    super("the Agent row could not be read");
    this.name = "LookupFailed";
  }
}

/** Read a header off either header-object shape Harper hands us. */
function readHeader(reqLike: any, name: string): string {
  return reqLike?.headers?.get?.(name) ?? reqLike?.headers?.asObject?.[name] ?? "";
}

/**
 * The URL-bound target id (`getId()`), or null. Only a detected string or
 * numeric target is an addressed POST, which this collection command refuses;
 * a throwing `getId()` leaves the request's addressing unknown and is treated
 * the same as no target.
 */
function urlBoundId(resource: any): string | number | null {
  try {
    const getId = resource?.getId;
    const id = typeof getId === "function" ? getId.call(resource) : undefined;
    if (typeof id === "string" || typeof id === "number") return id;
  } catch {
    /* getId() threw: addressing unknown */
  }
  return null;
}

/** A row from a table read, or null when the read returned no object. */
function asRow(value: any): Record<string, any> | null {
  if (value == null || typeof value !== "object" || value instanceof Response || Array.isArray(value)) return null;
  return value;
}

/**
 * The administrator admission (2.1). Returns a Response to return as-is, or
 * null when the caller is an administrator. Credential evidence is required
 * first; principal-policy refusals pass through unchanged, retry header
 * included.
 */
async function admitAdmin(ctx: any): Promise<Response | null> {
  const req = ctx?.request ?? ctx;
  if (!/^(Basic|TPS-Ed25519)(\s|$)/i.test(readHeader(req, "authorization"))) {
    return refusal(401, "authentication required");
  }
  const decided = await policyDecisionOrAnswer(resolveAgentAuth(ctx));
  if (decided instanceof Response) return decided;
  const verdict = admitPrincipalWrite(decided as { kind?: unknown; isAdmin?: unknown });
  const admission = adminCommandAdmission(verdict, (decided as { kind?: unknown } | null | undefined)?.kind);
  return admission.kind === "admit" ? null : refusal(admission.status, admission.code);
}

/**
 * Snapshot the request object's enumerable own string keys and their values,
 * called from `post` before admission (which awaits), so admission cannot be
 * raced by a caller changing the object while it runs. Parsing the snapshot
 * follows admission; only the exact key set present here is validated.
 */
function snapshotCommandInput(data: any): any {
  if (data == null || typeof data !== "object" || data instanceof Response || Array.isArray(data)) return data;
  const body = data as Record<string, unknown>;
  // Null prototype so an own `__proto__` key stays an ordinary key instead of
  // setting the snapshot's prototype and vanishing from the closed-object check.
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(body)) snapshot[key] = body[key];
  return snapshot;
}

/**
 * Validate the closed command object (2.1, R1) from the snapshot
 * `snapshotCommandInput` produced before admission. Nothing here awaits.
 *
 * Order follows resources/AgentKeyRegister.ts:116-124: unsafe wire value, the
 * shared id rule, then an explicit string check. The rule also accepts a safe
 * integer, which Agent registration converts to a string before storing; the
 * string check keeps a numeric wire value from being coerced here.
 */
function parseCommand(data: any): ParsedCommand | Response {
  if (data == null || typeof data !== "object" || data instanceof Response || Array.isArray(data)) {
    return refusal(400, "invalid_agent_command");
  }
  const body = data as Record<string, unknown>;
  const op = body.op;
  if (op !== "status" && op !== "promote" && op !== "recheck") return refusal(400, "invalid_agent_command");
  const idRaw = body.id;
  if (idRaw === undefined || idRaw === null) return refusal(400, "invalid_agent_id");
  if (isUnsafeAgentIdWireValue(idRaw)) return refusal(400, "invalid_agent_id");
  if (!isValidAgentId(idRaw)) return refusal(400, "invalid_agent_id");
  if (typeof idRaw !== "string") return refusal(400, "invalid_agent_id");
  const id: string = idRaw;
  const allowed = op === "status" ? ["id", "op", "status"] : op === "promote" ? ["defaultTrustTier", "id", "op"] : ["id", "op"];
  const keys = Object.keys(body);
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    return refusal(400, "invalid_agent_command");
  }
  if (op === "status") {
    const status = body.status;
    if (typeof status !== "string" || !STATUS_VALUES.includes(status as StatusValue)) {
      return refusal(400, "invalid_agent_command");
    }
    return { op, id, status: status as StatusValue };
  }
  if (op === "promote") {
    const tier = body.defaultTrustTier;
    if (typeof tier !== "string" || !TIER_VALUES.includes(tier as TierValue)) {
      return refusal(400, "invalid_agent_command");
    }
    return { op, id, tier: tier as TierValue };
  }
  return { op, id };
}

/** What one held execution answers. */
type HeldOutcome =
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "written"; readonly key: string; readonly stored: Record<string, unknown> }
  | { readonly kind: "rechecked"; readonly fenceCleared: boolean; readonly stored: Record<string, unknown> };

/** Throw when the hold-limit signal has fired. */
function assertHeld(signal: AbortSignal): void {
  if (signal.aborted) throw new HoldLimitAborted();
}

/**
 * `recheck` (R4): read the full row under the lock and clear the fence for a
 * strict-id object. Performs no Agent write; it changes this worker's marker.
 */
async function recheckHeld(table: any, id: string): Promise<HeldOutcome> {
  let row: any;
  try {
    row = await table.get(id, {});
  } catch {
    throw new LookupFailed();
  }
  if (row == null) return { kind: "refused", status: 404, code: "agent_not_found" };
  const stored = asRow(row);
  if (stored === null || stored.id !== id) throw new LookupFailed();
  // Read the response fields before the fence is cleared: an unreadable or
  // mismatched row keeps the marker, so a success answer never covers a row
  // this handler could not read.
  const answer = { id, status: stored.status, defaultTrustTier: stored.defaultTrustTier, updatedAt: stored.updatedAt };
  const fenceCleared = agentWriteOutcomeUnknown(id);
  clearAgentWriteOutcomeFence(id);
  return { kind: "rechecked", fenceCleared, stored: answer };
}

/**
 * Confirm the committed basis around staging. A proven basis change stays
 * `CommittedRowChanged`; a read that throws is an unreadable lookup and is
 * classified `LookupFailed` so the caller answers `agent_lookup_failed`.
 */
async function confirmBasis(table: any, id: string, basis: Record<string, any>): Promise<void> {
  try {
    await confirmCommittedRow(table, id, (current) => sameFullStoredRow(current, basis));
  } catch (err) {
    if (err instanceof CommittedRowChanged) throw err;
    throw new LookupFailed();
  }
}

/**
 * Run one status/promote command while the Agent lock is held (2.2).
 *
 * The basis is the row as read and classified in one owned transaction, then
 * confirmed before the one staged write and again after it; the journal entry
 * describes that write, so retained evidence does not establish durable
 * application. The committed row is read back after valid settlement evidence.
 * A pre-staging mismatch refuses `stored_row_changed` with nothing written.
 * The staged result is constructed first and the completion flag is set as the
 * callback's last action; the shared wrapper's journal coverage check then runs
 * before the transaction commits. Once that flag is set, any unresolved
 * exception fences the id before this function returns. An abort before it is
 * set leaves any existing marker unchanged.
 */
async function executeHeld(
  table: any,
  store: unknown,
  command: Extract<ParsedCommand, { op: "status" | "promote" }>,
  ctx: any,
  signal: AbortSignal,
): Promise<HeldOutcome> {
  const id = command.id;
  assertHeld(signal);
  const journal = new WriteJournal();
  // Set as the last action before returning the prepared result, once
  // the staged write and every pre-commit check have returned. Every later
  // unresolved exception fences the id, including a settlement rejection, a
  // lost journal entry, a coverage failure, a late CommittedRowChanged and a
  // verification exception. A throw inside the callback before this assignment
  // is a proven abort and leaves any existing fence unchanged.
  let commitMayHaveBegun = false;
  let staged:
    | { kind: "refused"; status: number; code: string }
    | {
        kind: "staged";
        basis: Record<string, any>;
        delta: Record<string, unknown>;
        entry: any;
        operation: any;
      };

  try {
    staged = await journal.run(() =>
      withOwnedTransaction(ctx, async (c: any) => {
        assertHeld(signal);
        if (table.primaryStore !== store) throw new Error("write journal: the Agent store changed before staging");
        // Fresh, unprojected read joined to the owned transaction.
        let read: any;
        try {
          read = await table.get(id, c);
        } catch {
          throw new LookupFailed();
        }
        if (read == null) return { kind: "refused" as const, status: 404, code: "agent_not_found" };
        const row = asRow(read);
        if (row === null || row.id !== id) throw new LookupFailed();
        const freshBasis = { ...row };
        if (command.op === "status") {
          // An absent status is active; an explicit null is deactivated
          // (src/lib/principal-status.ts). Either is writable as-is.
          const status = freshBasis.status;
          const recognized = status === undefined || status === null || status === "active" || status === "deactivated";
          if (!recognized) return { kind: "refused" as const, status: 409, code: "stored_row_changed" };
        } else {
          const kindRefusal = storedAgentKindRefusal(freshBasis.kind);
          if (kindRefusal !== null) return { kind: "refused" as const, status: 403, code: kindRefusal };
        }

        // Test-only: holds the command after its basis read and classification,
        // before any confirmation or staging (the exclusion matrix arms this).
        const afterReadPause = txnPausePoint("agent-admin-mutation-after-read");
        if (afterReadPause) await afterReadPause;
        const updatedAt = new Date().toISOString();
        const stagedFields: Record<string, unknown> =
          command.op === "status"
            ? { status: command.status, updatedAt }
            : { defaultTrustTier: command.tier, updatedAt };
        assertHeld(signal);
        // The basis must still be the committed row immediately before staging.
        await confirmBasis(table, id, freshBasis);
        assertHeld(signal);
        // Test-only: holds the command between the first confirmation and its one
        // staged write; a further confirmation follows the write (the exclusion
        // matrix arms this).
        const beforeCommitPause = txnPausePoint("agent-admin-mutation-before-commit");
        if (beforeCommitPause) await beforeCommitPause;
        await table.update(id, stagedFields, c);
        assertHeld(signal);
        // Test-only: holds the command after its one staged write and before the
        // second confirmation (the conflict cases arm this).
        const afterStagePause = txnPausePoint("agent-admin-mutation-after-stage");
        if (afterStagePause) await afterStagePause;
        await confirmBasis(table, id, freshBasis);

        // Retain the entry this attempt staged, so verification after
        // settlement can require the same entry and operation, not merely one
        // that names the same key. Application is recorded when the commit
        // runs, so key, cardinality, store identity and an already-invalid flag
        // are the settled facts checked here.
        if (table.primaryStore !== store) throw new Error("write journal: the Agent store changed during staging");
        const agentEntries = journal.entries.filter((item) => item?.operation?.store === store);
        const entry = agentEntries.length === 1 ? agentEntries[0] : undefined;
        if (!entry || typeof entry.operation.key !== "string" || entry.operation.key !== id) {
          throw new Error("write journal: the Agent write is not exactly one operation for the requested id");
        }
        if (entry.operation.store !== store) throw new Error("write journal: the staged write named another store");
        // Evidence that was already skipped or superseded is rejected before
        // settlement: the write will not apply, so this is a proven abort.
        if (entry.operation.skipped === true || entry.operation.superseded === true) {
          throw new Error("write journal: the staged Agent write was skipped or superseded");
        }
        assertHeld(signal);
        // Construct the staged result before the flag: a throw here is still a
        // proven abort. The flag marks the callback's last action; the shared
        // wrapper's journal coverage check follows this return.
        const prepared = { kind: "staged" as const, basis: freshBasis, delta: stagedFields, entry, operation: entry.operation };
        commitMayHaveBegun = true;
        return prepared;
      }),
    );
    if (staged.kind === "refused") return staged;
  } catch (err) {
    // Checked before any exception-type dispatch: once the callback reached its
    // last statement, no exception type — settlement rejection, a lost journal
    // entry, a coverage failure, a late CommittedRowChanged — is evidence that
    // the write did not land.
    if (commitMayHaveBegun) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    throw err;
  }

  // The owned transaction settled. Any throw in the following block fences the
  // id before this function returns, so no path leaves an applied write
  // unexplained.
  try {
    const { basis, delta, entry: stagedEntry, operation: stagedOperation } = staged;
    // Test-only: inert unless the fault-injection env opt-in is set and armed;
    // holds the command after settlement and before the committed read-back, so
    // a test can commit a competing change in that window and assert the fence.
    const settledPause = txnPausePoint("agent-admin-mutation-settled");
    if (settledPause) await settledPause;

    // The journal must still hold this attempt's entry: the same object, the
    // same operation reference, one Agent entry for this strict key.
    const entry = soleAgentEntry(journal.entries, store, id);
    if (
      entry === null ||
      entry !== stagedEntry ||
      entry.operation !== stagedOperation ||
      entry.operation.store !== store ||
      table.primaryStore !== store
    ) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }

    // Still under the key: read the committed row independently.
    const committed = await table.get(id, {});
    const row = asRow(committed);
    if (row === null || row.id !== id || !committedShowsFields(row, basis, delta)) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    if (command.op === "promote" && storedAgentKindRefusal(row.kind) !== null) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }

    const stored: Record<string, unknown> =
      command.op === "status"
        ? { id, status: row.status, updatedAt: row.updatedAt }
        : { id, defaultTrustTier: row.defaultTrustTier, updatedAt: row.updatedAt };
    return { kind: "written", key: entry.operation.key, stored };
  } catch {
    markAgentWriteOutcomeUnknown(id);
    return { kind: "unknown" };
  }
}

export class AgentAdminMutation extends Resource {
  // Permissive so the handler can answer a verified non-admin an explicit 403
  // and a caller without an accepted credential scheme an explicit 401 (even
  // when Harper authenticated it), rather than Harper's generic denial.
  allowCreate(): boolean {
    return true;
  }

  async post(data: any): Promise<Response> {
    const ctx = (this as any).getContext?.() ?? {};
    // Snapshot the request before the first await; admission resolves the caller
    // from the request context and completes before any validation, read or
    // acquisition. (Caller policy resolution may itself read a row.)
    const snapshot = snapshotCommandInput(data);
    const denied = await admitAdmin(ctx);
    if (denied !== null) return denied;

    // Addressed POSTs are not this collection command.
    if (urlBoundId(this) !== null) return refusal(400, "invalid_agent_command");

    const command = parseCommand(snapshot);
    if (command instanceof Response) return command;

    const table = (databases as any).flair?.Agent;
    if (!table || typeof table.get !== "function" || typeof table.update !== "function") {
      return refusal(503, "agent_write_unavailable");
    }
    // Captured once, before acquisition: the lock, both journal checks and the
    // post-settlement verification must all see this store.
    const store = table.primaryStore;
    if (!store) return refusal(503, "agent_write_unavailable");

    let outcome: AgentLockOutcome<HeldOutcome>;
    try {
      outcome = await withAgentWriteLock(
        store,
        command.id,
        (signal) =>
          command.op === "recheck" ? recheckHeld(table, command.id) : executeHeld(table, store, command, ctx, signal),
        { admin: true, establishes: command.op !== "promote" },
      );
    } catch (err) {
      if (err instanceof HoldLimitAborted) return refusal(503, "agent_busy");
      if (err instanceof LookupFailed) return refusal(503, "agent_lookup_failed");
      if (err instanceof CommittedRowChanged) return refusal(409, "stored_row_changed");
      // Constant format string + a structured data object.
      console.error("[agent-admin-mutation] the command failed before a confirmed write", { op: command.op, err });
      return refusal(503, "agent_write_unavailable");
    }

    const acquisitionRefusal = lockRefusal(outcome);
    if (acquisitionRefusal !== null) return acquisitionRefusal;

    // Test-only: the key is released here; this pause holds the HTTP response so
    // a test can observe the committed row and run another command meanwhile
    // (the separate visibility case arms this). It follows a successful lock
    // release for every callback that returned, including a refusal or a
    // recheck, and is skipped when the callback threw.
    const afterUnlockPause = txnPausePoint("agent-admin-mutation-after-unlock");
    if (afterUnlockPause) await afterUnlockPause;

    const value = (outcome as { kind: "done"; value: HeldOutcome }).value;
    if (value.kind === "refused") return refusal(value.status, value.code);
    if (value.kind === "unknown") return unknownOutcomeRefusal();
    if (value.kind === "rechecked") {
      return jsonResponse(200, { op: "recheck", fence_cleared: value.fenceCleared, stored: value.stored });
    }
    return jsonResponse(200, {
      op: command.op,
      update_hashes: [value.key],
      skipped_hashes: [],
      stored: value.stored,
    });
  }
}

// An MQTT SUBSCRIBE to this class is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(AgentAdminMutation);
