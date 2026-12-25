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
 *   {"op":"insertIdpPrincipal","id":"alice","kind":"human",
 *    "idpProvider":"github","idpSubject":"octocat"}         — IdP principal
 *   {"op":"restoreAgent","id":"alice","agent":{...},
 *    "sourceInstanceId":null}                               — archived row, operator only
 *
 * `insertIdpPrincipal` records an IdP identity mapping on the administrator's
 * word. It does not prove the subject: no request is made to the identity
 * provider.
 *
 * For parity with the CLI's existing status path, `status` accepts an
 * otherwise eligible row regardless of its stored `kind`, and only `promote`
 * applies a stored-kind refusal.
 *
 * `recheck` writes no Agent row: it reads the row under the lock and clears an
 * outcome-unknown fence (R4), a marker in one worker's memory
 * (resources/agent-write-lock.ts); signed authentication may record a replay
 * nonce. An ordinary refusal carries `error` alone (`invalid_archived_agent` also
 * names the `field`), an unknown outcome carries `error` and `remedy`, and a
 * principal-policy refusal carries `error` and `message`, plus `Retry-After`
 * when its read failed.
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
import { isDeepStrictEqual } from "node:util";
import { resolveAgentAuth } from "./agent-auth.js";
import { admitPrincipalWrite } from "./agent-status-guard.js";
import { policyDecisionOrAnswer } from "./principal-policy.js";
import { AGENT_ID_STRING_REMEDY, isValidAgentId, isUnsafeAgentIdWireValue } from "../src/lib/agent-id-rule.js";
import { storedAgentKindRefusal } from "../src/lib/principal-kind.js";
import { idpIdentityProblem } from "../src/lib/idp-identity.js";
import { isCanonicalEd25519Base64url } from "../src/lib/agent-key-register.js";
import { AGENT_HOME_FIELD, isForeignAgentHome, pickPrincipalWriteBackFields } from "../src/lib/agent-home-fields.js";
import { currentInstanceId } from "./instance-identity.js";
import { configuredAdminAgentIds } from "./agent-admin.js";
import { archivedAgentProblem, restoredAgentRecord } from "./restored-agent.js";
import { soulWriteSource } from "./soul-write-policy.js";
import { adminCommandAdmission } from "../src/lib/agent-admin-admission.js";
import { CommittedRowChanged, HARPER_MANAGED_FIELDS, committedShowsFields, confirmCommittedRow, sameFullStoredRow } from "./write-back.js";
import { keepStartTime, withOwnedTransaction } from "./request-transaction.js";
import { WriteJournal } from "./write-journal.js";
import { soleAgentEntry, soleAgentEntryForBasis } from "./write-journal-confirmation.js";
import { withKeyLock } from "./key-lock.js";
import { txnPausePoint } from "./txn-pause-point.js";
import {
  AGENT_LOCK_ATTEMPTS,
  AGENT_LOCK_WAIT_MS,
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
/** The `for` purposes implemented so far: provisioning (2b-i), rotation and removal (2b-ii), the MCP client grant (2c-i), the IdP principal (2c-ii), the restore of an archived agent (flair#2703). */
const PREPARE_PURPOSES = ["bootstrap", "agentAdd", "addPrincipal", "idpPrincipal", "rotateKey", "remove", "mcpGrant", "restoreAgent"] as const;
const PRINCIPAL_KINDS = ["agent", "human"] as const;

/** The creation gate namespace: distinct from the per-Agent key namespace. */
const CREATION_GATE_NAMESPACE = "flair-agent-creation";

type StatusValue = (typeof STATUS_VALUES)[number];
type TierValue = (typeof TIER_VALUES)[number];
type PreparePurpose = (typeof PREPARE_PURPOSES)[number];
type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

type ParsedCommand =
  | { readonly op: "status"; readonly id: string; readonly status: StatusValue }
  | { readonly op: "promote"; readonly id: string; readonly tier: TierValue }
  | { readonly op: "recheck"; readonly id: string }
  | { readonly op: "prepare"; readonly id: string; readonly for: PreparePurpose }
  | { readonly op: "insertAgent"; readonly id: string; readonly mode: "bootstrap" | "ordinary" | "mcpClient"; readonly publicKey: string }
  | { readonly op: "rotateKey"; readonly id: string; readonly expectedVersion: string; readonly publicKey: string }
  | { readonly op: "remove"; readonly id: string; readonly expectedVersion: string; readonly expectedPublicKey?: string }
  | {
      readonly op: "addPrincipal";
      readonly id: string;
      readonly kind: PrincipalKind;
      readonly name: string;
      readonly admin: boolean;
      readonly defaultTrustTier: TierValue;
      readonly runtime: string | null;
      readonly publicKey: string;
    }
  | { readonly op: "restoreAgent"; readonly id: string; readonly agent: Record<string, any>; readonly sourceInstanceId: string | null }
  | {
      readonly op: "insertIdpPrincipal";
      readonly id: string;
      readonly kind: PrincipalKind;
      readonly idpProvider: string;
      readonly idpSubject: string;
    };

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
 * whether the administrator came with the operator's Basic credential.
 * Credential evidence is required first; principal-policy refusals pass
 * through unchanged, retry header included.
 */
async function admitAdmin(ctx: any): Promise<Response | { operator: boolean }> {
  const req = ctx?.request ?? ctx;
  if (!/^(Basic|TPS-Ed25519)(\s|$)/i.test(readHeader(req, "authorization"))) {
    return refusal(401, "authentication required");
  }
  const decided = await policyDecisionOrAnswer(resolveAgentAuth(ctx));
  if (decided instanceof Response) return decided;
  const verdict = admitPrincipalWrite(decided as { kind?: unknown; isAdmin?: unknown });
  const admission = adminCommandAdmission(verdict, (decided as { kind?: unknown } | null | undefined)?.kind);
  if (admission.kind !== "admit") return refusal(admission.status, admission.code);
  return { operator: soulWriteSource(ctx, decided as any) === "operator" };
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
 * Registration (resources/AgentKeyRegister.ts:116-124) and this endpoint share
 * the unsafe-wire and id-rule checks. Registration then converts an accepted
 * number to a string; this endpoint requires a string.
 */
function parseCommand(data: any): ParsedCommand | Response {
  if (data == null || typeof data !== "object" || data instanceof Response || Array.isArray(data)) {
    return refusal(400, "invalid_agent_command");
  }
  const body = data as Record<string, unknown>;
  const op = body.op;
  if (
    op !== "status" &&
    op !== "promote" &&
    op !== "recheck" &&
    op !== "prepare" &&
    op !== "insertAgent" &&
    op !== "addPrincipal" &&
    op !== "insertIdpPrincipal" &&
    op !== "restoreAgent" &&
    op !== "rotateKey" &&
    op !== "remove"
  ) {
    return refusal(400, "invalid_agent_command");
  }
  const idRaw = body.id;
  if (idRaw === undefined || idRaw === null) return refusal(400, "invalid_agent_id");
  if (isUnsafeAgentIdWireValue(idRaw)) return refusal(400, "invalid_agent_id");
  // Removal keeps literal legacy ids (dotted ids, `owner*`) removable, on the
  // command and on its preparation only (R7). Such an id is an exact nonempty
  // string, is stored under exactly that key, and never becomes a file path.
  const removalId = op === "remove" || (op === "prepare" && body.for === "remove");
  if (removalId) {
    if (typeof idRaw !== "string" || idRaw.length === 0) return refusal(400, "invalid_agent_id");
  } else {
    if (!isValidAgentId(idRaw)) return refusal(400, "invalid_agent_id");
    if (typeof idRaw !== "string") return refusal(400, "invalid_agent_id");
  }
  const id: string = idRaw;
  const allowed =
    op === "status" ? ["id", "op", "status"]
    : op === "promote" ? ["defaultTrustTier", "id", "op"]
    : op === "prepare" ? ["for", "id", "op"]
    : op === "insertAgent" ? ["id", "mode", "op", "publicKey"]
    : op === "addPrincipal" ? ["admin", "defaultTrustTier", "id", "kind", "name", "op", "publicKey", "runtime"]
    : op === "insertIdpPrincipal" ? ["id", "idpProvider", "idpSubject", "kind", "op"]
    : op === "restoreAgent" ? ["agent", "id", "op", "sourceInstanceId"]
    : op === "rotateKey" ? ["expectedVersion", "id", "op", "publicKey"]
    : op === "remove" ? ["expectedPublicKey", "expectedVersion", "id", "op"]
    : ["id", "op"];
  const keys = Object.keys(body);
  // `expectedPublicKey` is optional on `remove`: a caller sends it when it knows
  // the key it expects. Every other key in `allowed` is required.
  const optional = op === "remove" ? ["expectedPublicKey"] : [];
  if (keys.some((key) => !allowed.includes(key)) || allowed.some((key) => !optional.includes(key) && !keys.includes(key))) {
    return refusal(400, "invalid_agent_command");
  }
  if (op === "prepare") {
    const purpose = body.for;
    if (typeof purpose !== "string" || !PREPARE_PURPOSES.includes(purpose as PreparePurpose)) {
      return refusal(400, "invalid_agent_command");
    }
    return { op, id, for: purpose as PreparePurpose };
  }
  if (op === "rotateKey") {
    if (typeof body.expectedVersion !== "string" || body.expectedVersion.length === 0) {
      return refusal(400, "invalid_agent_command");
    }
    if (!isCanonicalEd25519Base64url(body.publicKey)) return refusal(400, "invalid_agent_command");
    return { op, id, expectedVersion: body.expectedVersion, publicKey: body.publicKey as string };
  }
  if (op === "remove") {
    if (typeof body.expectedVersion !== "string" || body.expectedVersion.length === 0) {
      return refusal(400, "invalid_agent_command");
    }
    const expectedPublicKey = body.expectedPublicKey;
    if (expectedPublicKey !== undefined && (typeof expectedPublicKey !== "string" || expectedPublicKey.length === 0)) {
      return refusal(400, "invalid_agent_command");
    }
    return { op, id, expectedVersion: body.expectedVersion, ...(typeof expectedPublicKey === "string" ? { expectedPublicKey } : {}) };
  }
  if (op === "insertAgent") {
    const mode = body.mode;
    if (mode !== "bootstrap" && mode !== "ordinary" && mode !== "mcpClient") return refusal(400, "invalid_agent_command");
    if (!isCanonicalEd25519Base64url(body.publicKey)) return refusal(400, "invalid_agent_command");
    return { op, id, mode, publicKey: body.publicKey as string };
  }
  if (op === "addPrincipal") {
    const kind = body.kind;
    if (typeof kind !== "string" || !PRINCIPAL_KINDS.includes(kind as PrincipalKind)) {
      return refusal(400, "invalid_agent_command");
    }
    if (typeof body.name !== "string" || body.name.length === 0) return refusal(400, "invalid_agent_command");
    if (typeof body.admin !== "boolean") return refusal(400, "invalid_agent_command");
    const tier = body.defaultTrustTier;
    if (typeof tier !== "string" || !TIER_VALUES.includes(tier as TierValue)) {
      return refusal(400, "invalid_agent_command");
    }
    if (body.runtime !== null && typeof body.runtime !== "string") return refusal(400, "invalid_agent_command");
    if (!isCanonicalEd25519Base64url(body.publicKey)) return refusal(400, "invalid_agent_command");
    return {
      op,
      id,
      kind: kind as PrincipalKind,
      name: body.name,
      admin: body.admin,
      defaultTrustTier: tier as TierValue,
      runtime: body.runtime as string | null,
      publicKey: body.publicKey as string,
    };
  }
  if (op === "restoreAgent") {
    const agent = asRow(body.agent);
    const source = body.sourceInstanceId;
    if (agent === null || (source !== null && (typeof source !== "string" || source === ""))) return refusal(400, "invalid_agent_command");
    return { op, id, agent, sourceInstanceId: source as string | null };
  }
  if (op === "insertIdpPrincipal") {
    // The administrator's word records a mapping; it does not prove the
    // subject. The kind uses the same closed set as addPrincipal, and the
    // identity pair uses the shared rule the CLI applies before its first command.
    const kind = body.kind;
    if (typeof kind !== "string" || !PRINCIPAL_KINDS.includes(kind as PrincipalKind)) {
      return refusal(400, "invalid_agent_command");
    }
    if (idpIdentityProblem(body.idpProvider, body.idpSubject) !== null) {
      // A NEW code: the CLI reads invalid_agent_command as "upgrade the server".
      return refusal(400, "invalid_idp_identity");
    }
    return {
      op,
      id,
      kind: kind as PrincipalKind,
      idpProvider: body.idpProvider as string,
      idpSubject: body.idpSubject as string,
    };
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
  | { readonly kind: "rechecked"; readonly fenceCleared: boolean; readonly stored: Record<string, unknown> }
  | { readonly kind: "prepared"; readonly stored: Record<string, unknown> }
  | {
      readonly kind: "mutated";
      readonly effect: "inserted" | "updated" | "deleted";
      readonly ack: "inserted_hashes" | "update_hashes" | "deleted_hashes";
      readonly stored: Record<string, unknown> | null;
      /** A create's stored-row version, or null when the entry read under the
       *  lock is not the committed row or cannot be read (2c-i section 2). */
      readonly version?: string | null;
    };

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
async function confirmBasis(table: any, id: string, basis: Record<string, any> | null): Promise<void> {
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
  // Set as the last action before returning the prepared result, once the
  // staged write and every check in this handler's callback have returned. The
  // shared coverage check runs after it. Every later unresolved exception fences
  // the id, including a settlement rejection, a lost journal entry, a coverage
  // failure, a late CommittedRowChanged and a verification exception. A throw
  // inside the callback before this assignment is a proven abort and leaves any
  // existing fence unchanged.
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
    if (err instanceof CommittedRowChanged) return { kind: "refused", status: 409, code: "stored_row_changed" };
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

/**
 * Run one `rotateKey` or `remove` command while the Agent lock is held
 * (section 2). The basis is the fresh unprojected row in one owned transaction.
 * A row, entry or version that cannot be read is a lookup failure (503). A
 * readable entry that does not match the row, or does not carry the prepared
 * version, refuses 409 `stored_row_changed` with nothing staged. The basis is
 * confirmed before and after the one staged write: rotation stages
 * `{publicKey, updatedAt}` with one `table.update`, removal stages one
 * `table.delete` that must return true. A basis that differs at the check after
 * staging aborts the transaction and answers the same 409. R3: the settled
 * journal entry must be applied, neither skipped nor superseded, and carry this
 * basis as `before`; otherwise the id is fenced and the outcome is unknown.
 *
 * R6: removal keeps the transaction's first read time (keepStartTime) before
 * anything is staged, and its delete applies to the prepared version only: when
 * a write committed in the gap makes Harper run the delete again on another
 * version, the transaction aborts and the outcome is unknown. A `deleted`
 * answer needs both the entry and an absent read-back, never the entry alone.
 */
async function executeVersionedHeld(
  table: any,
  store: any,
  command: Extract<ParsedCommand, { op: "rotateKey" | "remove" }>,
  ctx: any,
  signal: AbortSignal,
): Promise<HeldOutcome> {
  const id = command.id;
  const removing = command.op === "remove";
  assertHeld(signal);
  const journal = new WriteJournal();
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
        if (removing) {
          // The delete takes the read's start time (R6); any kind or status is
          // removable, so no stored-kind rule applies here.
          keepStartTime(c);
        } else {
          const kindRefusal = storedAgentKindRefusal(freshBasis.kind);
          if (kindRefusal !== null) return { kind: "refused" as const, status: 403, code: kindRefusal };
        }
        const entry = await uncachedEntry(store, id);
        // R2: the optional expected key is compared under the lock, beside the
        // version read, against the row this command will delete.
        const expectedPublicKey = removing ? (command as Extract<ParsedCommand, { op: "remove" }>).expectedPublicKey : undefined;
        if (
          !sameFullStoredRow(entry.value, freshBasis) ||
          String(entry.version) !== command.expectedVersion ||
          (expectedPublicKey !== undefined && freshBasis.publicKey !== expectedPublicKey)
        ) {
          return { kind: "refused" as const, status: 409, code: "stored_row_changed" };
        }

        // Test-only: holds the command after its basis and version check,
        // before any confirmation or staging.
        const afterReadPause = removing
          ? txnPausePoint("agent-admin-mutation-remove-after-read")
          : txnPausePoint("agent-admin-mutation-rotation-after-read");
        if (afterReadPause) await afterReadPause;
        const updatedAt = new Date().toISOString();
        const stagedFields: Record<string, unknown> = removing
          ? {}
          : { publicKey: (command as Extract<ParsedCommand, { op: "rotateKey" }>).publicKey, updatedAt };
        assertHeld(signal);
        await confirmBasis(table, id, freshBasis);
        assertHeld(signal);
        const beforeCommitPause = removing
          ? txnPausePoint("agent-admin-mutation-remove-before-commit")
          : txnPausePoint("agent-admin-mutation-rotation-before-commit");
        if (beforeCommitPause) await beforeCommitPause;
        if (removing) {
          const deleted = await table.delete(id, c);
          if (deleted !== true) throw new Error("write journal: the Agent row delete was not confirmed");
        } else {
          await table.update(id, stagedFields, c);
        }
        assertHeld(signal);
        const afterStagePause = removing
          ? txnPausePoint("agent-admin-mutation-remove-after-stage")
          : txnPausePoint("agent-admin-mutation-rotation-after-stage");
        if (afterStagePause) await afterStagePause;
        await confirmBasis(table, id, freshBasis);

        if (table.primaryStore !== store) throw new Error("write journal: the Agent store changed during staging");
        const agentEntries = journal.entries.filter((item) => item?.operation?.store === store);
        const stagedEntry = agentEntries.length === 1 ? agentEntries[0] : undefined;
        if (!stagedEntry || typeof stagedEntry.operation.key !== "string" || stagedEntry.operation.key !== id) {
          throw new Error("write journal: the Agent write is not exactly one operation for the requested id");
        }
        if (stagedEntry.operation.store !== store) throw new Error("write journal: the staged write named another store");
        if (stagedEntry.operation.skipped === true || stagedEntry.operation.superseded === true) {
          throw new Error("write journal: the staged Agent write was skipped or superseded");
        }
        if (removing) {
          // When another write to this row committed first, Harper runs the
          // staged delete again on the row it finds then. The delete applies to
          // the prepared version only, also when that write started earlier.
          const operation = stagedEntry.operation;
          const commit = operation.commit;
          operation.commit = (...args: any[]) => {
            if (String(args[1]?.version) !== command.expectedVersion) throw new CommittedRowChanged();
            return commit.apply(operation, args);
          };
        }
        assertHeld(signal);
        const prepared = { kind: "staged" as const, basis: freshBasis, delta: stagedFields, entry: stagedEntry, operation: stagedEntry.operation };
        commitMayHaveBegun = true;
        return prepared;
      }),
    );
    if (staged.kind === "refused") return staged;
  } catch (err) {
    if (commitMayHaveBegun) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    if (err instanceof CommittedRowChanged) return { kind: "refused", status: 409, code: "stored_row_changed" };
    throw err;
  }

  try {
    const { basis, delta, entry: stagedEntry, operation: stagedOperation } = staged;
    // Test-only: holds the command after settlement and before the committed
    // read-back.
    const settledPause = removing
      ? txnPausePoint("agent-admin-mutation-remove-settled")
      : txnPausePoint("agent-admin-mutation-rotation-settled");
    if (settledPause) await settledPause;

    // R3: one applied, neither-skipped-nor-superseded Agent entry for this id
    // whose `before` is the row this command read before staging.
    const entry = soleAgentEntryForBasis(journal.entries, store, id, basis);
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
    const committed = await table.get(id, {});
    if (removing) {
      // R6: absence is the second, independent half of a `deleted` answer.
      if (committed != null) {
        markAgentWriteOutcomeUnknown(id);
        return { kind: "unknown" };
      }
      return { kind: "mutated", effect: "deleted", ack: "deleted_hashes", stored: null };
    }
    const row = asRow(committed);
    if (row === null || row.id !== id || !committedShowsFields(row, basis, delta)) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    return {
      kind: "mutated",
      effect: "updated",
      ack: "update_hashes",
      stored: { id, publicKey: row.publicKey, updatedAt: row.updatedAt },
    };
  } catch {
    markAgentWriteOutcomeUnknown(id);
    return { kind: "unknown" };
  }
}

/** Thrown when the Agent roster cannot be counted: an unavailable, malformed or throwing iterator. */
class RosterUnreadable extends Error {
  constructor() {
    super("the Agent roster could not be read");
    this.name = "RosterUnreadable";
  }
}

/**
 * Every raw Agent row, counted with an explicit fresh context: deactivated,
 * human, legacy and surface rows included. A read that throws, or an iterator
 * that is absent, is {@link RosterUnreadable}, never an empty roster.
 */
async function countRoster(table: any): Promise<number> {
  if (typeof table?.search !== "function") throw new RosterUnreadable();
  let count = 0;
  try {
    const roster = table.search({}, {});
    if (roster === null || typeof roster !== "object") throw new RosterUnreadable();
    for await (const _row of roster) count += 1;
  } catch {
    throw new RosterUnreadable();
  }
  return count;
}

/** The server-built Agent seed row (the same fields the CLI seed used to send). */
function agentSeedRecord(
  id: string,
  publicKey: string,
  now: string,
  home: string | null,
  runtime?: "headless",
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id,
    name: id,
    type: "agent",
    kind: "agent",
    status: "active",
    displayName: id,
    admin: false,
    defaultTrustTier: "unverified",
    publicKey,
    createdAt: now,
    updatedAt: now,
  };
  // A machine client is a headless agent; the server sets this, never the caller.
  if (runtime !== undefined) record.runtime = runtime;
  record[AGENT_HOME_FIELD] = home;
  return record;
}

/** The server-built principal creation row for one `addPrincipal` command. */
function principalSeedRecord(
  command: Extract<ParsedCommand, { op: "addPrincipal" }>,
  now: string,
  home: string | null,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: command.id,
    name: command.name,
    displayName: command.name,
    kind: command.kind,
    type: command.kind === "human" ? "human" : "agent",
    status: "active",
    publicKey: command.publicKey,
    defaultTrustTier: command.defaultTrustTier,
    role: command.admin ? "admin" : "agent",
    admin: command.admin,
    runtime: command.runtime,
    createdAt: now,
    updatedAt: now,
  };
  record[AGENT_HOME_FIELD] = home;
  return record;
}

/** The server-built principal creation row for one `insertIdpPrincipal` command. */
function idpPrincipalSeedRecord(
  command: Extract<ParsedCommand, { op: "insertIdpPrincipal" }>,
  now: string,
  home: string | null,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: command.id,
    name: command.id,
    displayName: command.id,
    kind: command.kind,
    type: command.kind,
    status: "active",
    publicKey: `idp:${command.idpProvider}:${command.idpSubject}`,
    admin: false,
    defaultTrustTier: "endorsed",
    originatorInstanceId: home,
    createdAt: now,
    updatedAt: now,
  };
  return record;
}

/** Fields a principal write-back must leave exactly as stored. */
const PRINCIPAL_PRESERVED_FIELDS = [
  "publicKey",
  "createdAt",
  AGENT_HOME_FIELD,
  "_syncedFrom",
  "_originatorInstanceId",
  "_syncedAt",
] as const;

/** Do the basis's preserved fields still hold their stored values? */
function preservesPrincipalFields(committed: any, basis: Record<string, any>): boolean {
  return PRINCIPAL_PRESERVED_FIELDS.every((field) => committed?.[field] === basis[field]);
}

/** Does the committed row show every field of the record this command staged, and nothing else but Harper's timestamps? */
function committedShowsCreatedRow(committed: any, record: Record<string, unknown>): boolean {
  if (committed == null || typeof committed !== "object" || Array.isArray(committed)) return false;
  const managed = new Set<string>(HARPER_MANAGED_FIELDS);
  const showsEveryField = Object.entries(record).every(([field, value]) => isDeepStrictEqual(committed?.[field], value));
  const hasNoExtraField = Object.keys(committed).every((field) => managed.has(field) || Object.hasOwn(record, field));
  return showsEveryField && hasNoExtraField;
}

/** The uncached primary-store entry for one id, or a lookup failure. */
async function uncachedEntry(store: any, id: string): Promise<{ version: number; value: unknown }> {
  let entry: any;
  try {
    if (typeof store?.getEntry !== "function") throw new LookupFailed();
    entry = await store.getEntry(id, { uncachedRead: true });
  } catch {
    throw new LookupFailed();
  }
  if (entry == null || typeof entry !== "object") throw new LookupFailed();
  const version = entry.version;
  if (typeof version !== "number" || !Number.isFinite(version)) throw new LookupFailed();
  return { version, value: entry.value };
}

/**
 * `prepare` for `rotateKey` and `remove` (section 1): run under the id lock,
 * the row must exist; rotation applies its stored-kind rule, removal accepts
 * any kind and status. The version is the uncached entry's, encoded without
 * rounding. An entry that does not match the fresh full row, or a version that
 * is not a finite number, is a lookup failure. The hold-limit signal is checked
 * after every read, so a first read that settles past the limit refuses here
 * and starts no second read.
 */
async function prepareExistingHeld(
  store: any,
  table: any,
  command: Extract<ParsedCommand, { op: "prepare" }>,
  signal: AbortSignal,
): Promise<HeldOutcome> {
  const id = command.id;
  assertHeld(signal);
  let read: any;
  try {
    read = await table.get(id, {});
  } catch {
    throw new LookupFailed();
  }
  assertHeld(signal);
  if (read == null) return { kind: "refused", status: 404, code: "agent_not_found" };
  const row = asRow(read);
  if (row === null || row.id !== id) throw new LookupFailed();
  if (command.for === "rotateKey") {
    const kindRefusal = storedAgentKindRefusal(row.kind);
    if (kindRefusal !== null) return { kind: "refused", status: 403, code: kindRefusal };
  }
  const entry = await uncachedEntry(store, id);
  assertHeld(signal);
  if (!sameFullStoredRow(entry.value, row)) throw new LookupFailed();
  return {
    kind: "prepared",
    stored: { op: "prepare", for: command.for, id, protocol: 1, mode: null, version: String(entry.version) },
  };
}

/**
 * `prepare` (section 1): a fresh unprojected roster read decides the mode; the
 * target row's stored kind is classified for `addPrincipal`. Makes no Agent mutation,
 * takes no lock and reserves nothing. `mcpGrant` and `idpPrincipal` are
 * answered before any read: the first has a fixed mode, the second has none,
 * and neither freezes a version.
 */
async function prepareCommand(table: any, command: Extract<ParsedCommand, { op: "prepare" }>): Promise<HeldOutcome> {
  // A grant creates a machine client, which no roster rule covers: its mode is
  // fixed and its preparation reads no roster (2c-i section 1).
  if (command.for === "mcpGrant") {
    return {
      kind: "prepared",
      stored: { op: "prepare", for: command.for, id: command.id, protocol: 1, mode: "mcpClient", version: null },
    };
  }
  if (command.for === "idpPrincipal") {
    return {
      kind: "prepared",
      stored: { op: "prepare", for: command.for, id: command.id, protocol: 1, mode: null, version: null },
    };
  }
  const roster = await countRoster(table);
  if (command.for === "bootstrap" && roster > 0) {
    return { kind: "refused", status: 409, code: "bootstrap_roster_not_empty" };
  }
  const mode = command.for === "bootstrap" ? "bootstrap" : command.for === "agentAdd" ? (roster === 0 ? "bootstrap" : "ordinary") : null;
  if (command.for === "addPrincipal" && roster > 0) {
    let read: any;
    try {
      read = await table.get(command.id, {});
    } catch {
      throw new LookupFailed();
    }
    if (read != null) {
      const row = asRow(read);
      if (row === null || row.id !== command.id) throw new LookupFailed();
      const kindRefusal = storedAgentKindRefusal(row.kind);
      if (kindRefusal !== null) return { kind: "refused", status: 403, code: kindRefusal };
    }
  }
  return {
    kind: "prepared",
    stored: { op: "prepare", for: command.for, id: command.id, protocol: 1, mode, version: null },
  };
}

/**
 * Run one `insertAgent`, `addPrincipal`, `insertIdpPrincipal` or
 * `restoreAgent` command while the creation gate and the Agent lock are held
 * (section 2). Only insertAgent's bootstrap and ordinary modes check the
 * roster, in a fresh context. The basis read, the one staged create or
 * write-back and the journal entry that names it all run in one owned
 * transaction; the basis is confirmed before and after
 * staging, and the committed row is verified after settlement. R3: the sole
 * Agent operation must carry a `before` equal to the pre-stage basis (absent
 * for a create, the full stored row for a write-back).
 */
async function executeCreationHeld(
  table: any,
  store: unknown,
  command: Extract<ParsedCommand, { op: "insertAgent" | "addPrincipal" | "insertIdpPrincipal" | "restoreAgent" }>,
  ctx: any,
  signal: AbortSignal,
): Promise<HeldOutcome> {
  const id = command.id;
  assertHeld(signal);
  const journal = new WriteJournal();
  let commitMayHaveBegun = false;
  let staged:
    | { kind: "refused"; status: number; code: string }
    | {
        kind: "staged";
        basis: Record<string, any> | null;
        delta: Record<string, unknown>;
        effect: "inserted" | "updated";
        ack: "inserted_hashes" | "update_hashes";
        entry: any;
        operation: any;
      };

  try {
    staged = await journal.run(() =>
      withOwnedTransaction(ctx, async (c: any) => {
        assertHeld(signal);
        if (table.primaryStore !== store) throw new Error("write journal: the Agent store changed before staging");
        if (command.op === "insertAgent" && command.mode !== "mcpClient") {
          const roster = await countRoster(table);
          if (command.mode === "bootstrap") {
            if (roster > 0) return { kind: "refused" as const, status: 409, code: "bootstrap_roster_not_empty" };
          } else if (roster === 0) {
            // The roster this command prepared against is gone: the frozen
            // mode cannot execute, and a bootstrap retry is not attempted.
            return { kind: "refused" as const, status: 409, code: "stored_row_changed" };
          }
        }
        // Test-only: holds the command after any roster decision and before the
        // basis read (the bootstrap race arms this on both instances).
        const afterRosterPause = txnPausePoint("agent-admin-mutation-creation-after-roster");
        if (afterRosterPause) await afterRosterPause;

        let read: any;
        try {
          read = await table.get(id, c);
        } catch {
          throw new LookupFailed();
        }
        let basis: Record<string, any> | null = null;
        if (read != null) {
          const row = asRow(read);
          if (row === null || row.id !== id) throw new LookupFailed();
          basis = { ...row };
        }
        assertHeld(signal);
        const afterReadPause = txnPausePoint("agent-admin-mutation-creation-after-read");
        if (afterReadPause) await afterReadPause;

        const now = new Date().toISOString();
        let delta: Record<string, unknown>;
        let effect: "inserted" | "updated";
        let ack: "inserted_hashes" | "update_hashes";
        if (command.op === "addPrincipal" && basis !== null) {
          const kindRefusal = storedAgentKindRefusal(basis.kind);
          if (kindRefusal !== null) return { kind: "refused" as const, status: 403, code: kindRefusal };
          if (isForeignAgentHome(basis, await currentInstanceId())) {
            return { kind: "refused" as const, status: 409, code: "originator_instance_immutable" };
          }
          // The write-back carries only the allow-listed fields of the row this
          // command built; key, creation time, home and federation stamps stay.
          delta = pickPrincipalWriteBackFields(principalSeedRecord(command, now, null));
          effect = "updated";
          ack = "update_hashes";
        } else {
          // No other command takes the write-back branch: any existing row
          // means the create cannot record what it was asked to record.
          if (basis !== null) {
            return { kind: "refused" as const, status: 409, code: "agent_already_exists" };
          }
          delta =
            command.op === "insertAgent"
              ? agentSeedRecord(
                  id,
                  command.publicKey,
                  now,
                  await currentInstanceId(),
                  command.mode === "mcpClient" ? "headless" : undefined,
                )
              : command.op === "insertIdpPrincipal"
                ? idpPrincipalSeedRecord(command, now, await currentInstanceId())
              : command.op === "restoreAgent"
                ? restoredAgentRecord(command.agent, command.sourceInstanceId, now, await currentInstanceId())
                : principalSeedRecord(command, now, await currentInstanceId());
          effect = "inserted";
          ack = "inserted_hashes";
        }
        assertHeld(signal);
        await confirmBasis(table, id, basis);
        assertHeld(signal);
        const beforeCommitPause = txnPausePoint("agent-admin-mutation-creation-before-commit");
        if (beforeCommitPause) await beforeCommitPause;
        if (effect === "inserted") await table.create(delta, c);
        else await table.update(id, delta, c);
        assertHeld(signal);
        const afterStagePause = txnPausePoint("agent-admin-mutation-creation-after-stage");
        if (afterStagePause) await afterStagePause;
        await confirmBasis(table, id, basis);

        if (table.primaryStore !== store) throw new Error("write journal: the Agent store changed during staging");
        const agentEntries = journal.entries.filter((item) => item?.operation?.store === store);
        const entry = agentEntries.length === 1 ? agentEntries[0] : undefined;
        if (!entry || typeof entry.operation.key !== "string" || entry.operation.key !== id) {
          throw new Error("write journal: the Agent write is not exactly one operation for the requested id");
        }
        if (entry.operation.store !== store) throw new Error("write journal: the staged write named another store");
        if (entry.operation.skipped === true || entry.operation.superseded === true) {
          throw new Error("write journal: the staged Agent write was skipped or superseded");
        }
        assertHeld(signal);
        const prepared = { kind: "staged" as const, basis, delta, effect, ack, entry, operation: entry.operation };
        commitMayHaveBegun = true;
        return prepared;
      }),
    );
    if (staged.kind === "refused") return staged;
  } catch (err) {
    if (commitMayHaveBegun) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    if (err instanceof CommittedRowChanged) return { kind: "refused", status: 409, code: "stored_row_changed" };
    throw err;
  }

  try {
    const { basis, delta, effect, ack, entry: stagedEntry, operation: stagedOperation } = staged;
    // Test-only: holds the command after settlement and before the committed
    // read-back.
    const settledPause = txnPausePoint("agent-admin-mutation-creation-settled");
    if (settledPause) await settledPause;
    // R3: one Agent operation for this store and strict id, applied, neither
    // skipped nor superseded, whose `before` is the pre-stage basis.
    const entry = soleAgentEntryForBasis(journal.entries, store, id, basis);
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
    const committed = await table.get(id, {});
    if (effect === "inserted") {
      if (!committedShowsCreatedRow(committed, delta)) {
        markAgentWriteOutcomeUnknown(id);
        return { kind: "unknown" };
      }
      // The answer's version names the exact row this create committed: the
      // uncached entry under this lock must still be that row. A fault or a
      // different entry answers null, and the caller sends no delete.
      let version: string | null = null;
      try {
        const entry = await uncachedEntry(store, id);
        if (sameFullStoredRow(entry.value, committed)) version = String(entry.version);
      } catch {
        version = null;
      }
      return { kind: "mutated", effect, ack, stored: { ...(committed as Record<string, unknown>) }, version };
    }
    const row = asRow(committed);
    if (
      row === null ||
      row.id !== id ||
      basis === null ||
      !committedShowsFields(row, basis, delta) ||
      !preservesPrincipalFields(row, basis)
    ) {
      markAgentWriteOutcomeUnknown(id);
      return { kind: "unknown" };
    }
    return { kind: "mutated", effect, ack, stored: { id, ...pickPrincipalWriteBackFields(row) } };
  } catch {
    markAgentWriteOutcomeUnknown(id);
    return { kind: "unknown" };
  }
}

function lockedErrorResponse(err: unknown, op: string): Response {
  if (err instanceof HoldLimitAborted) return refusal(503, "agent_busy");
  if (err instanceof RosterUnreadable) return refusal(503, "principal_roster_unreadable");
  if (err instanceof LookupFailed) return refusal(503, "agent_lookup_failed");
  // Constant format string + a structured data object.
  console.error("[agent-admin-mutation] the command failed", { op, err });
  return refusal(503, "agent_write_unavailable");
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
    const admitted = await admitAdmin(ctx);
    if (admitted instanceof Response) return admitted;

    // Addressed POSTs are not this collection command.
    if (urlBoundId(this) !== null) return refusal(400, "invalid_agent_command");

    const command = parseCommand(snapshot);
    if (command instanceof Response) return command;
    // A restore chooses creation time, home and sync stamps, which no other command allows.
    if ((command.op === "prepare" ? command.for : command.op) === "restoreAgent" && !admitted.operator) return refusal(403, "operator_required");

    const table = (databases as any).flair?.Agent;
    if (!table || typeof table.get !== "function" || typeof table.update !== "function") {
      return refusal(503, "agent_write_unavailable");
    }
    const creates = command.op === "insertAgent" || command.op === "addPrincipal" || command.op === "insertIdpPrincipal" || command.op === "restoreAgent";
    if (creates && typeof table.create !== "function") return refusal(503, "agent_write_unavailable");
    if (command.op === "remove" && typeof table.delete !== "function") return refusal(503, "agent_write_unavailable");
    const field = command.op === "restoreAgent" ? archivedAgentProblem(table, command.id, command.agent) : null;
    if (field !== null) return jsonResponse(400, { error: "invalid_archived_agent", field });
    // Captured once, before acquisition: the lock, both journal checks and the
    // post-settlement verification must all see this store.
    const store = table.primaryStore;
    if (!store) return refusal(503, "agent_write_unavailable");

    // `prepare` makes no Agent mutation and does not clear a fence (section 1).
    // For rotation and removal it reads the target under the id lock, so it does
    // take that lock for the check. A removal's preparation passes an existing
    // fence, as the removal itself does: it is the command's only source of the
    // version, and `recheck` does not take a legacy id. A rotation's is refused.
    if (command.op === "prepare") {
      try {
        if (command.for === "rotateKey" || command.for === "remove") {
          // Rotation and removal read the target under the id lock (section 1);
          // the hold-limit signal is checked after every read.
          const existing = await withAgentWriteLock(store, command.id, (signal) => prepareExistingHeld(store, table, command, signal), {
            admin: true,
            establishes: command.for === "remove",
          });
          const refusedRotation = lockRefusal(existing);
          if (refusedRotation !== null) return refusedRotation;
          if (existing.kind !== "done") return refusal(503, "agent_write_unavailable");
          const held = existing.value;
          if (held.kind === "refused") return refusal(held.status, held.code);
          if (held.kind !== "prepared") return refusal(503, "agent_write_unavailable");
          return jsonResponse(200, held.stored);
        }
        const prepared = await prepareCommand(table, command);
        if (prepared.kind === "refused") {
          const refused = prepared as Extract<HeldOutcome, { kind: "refused" }>;
          return refusal(refused.status, refused.code);
        }
        const answered = prepared as Extract<HeldOutcome, { kind: "prepared" }>;
        return jsonResponse(200, answered.stored);
      } catch (err) {
        return lockedErrorResponse(err, command.op);
      }
    }

    const runLocked = async (): Promise<{ response: Response | null; outcome?: AgentLockOutcome<HeldOutcome> }> => {
      // The held result, kept so a lock release that throws after the command
      // settled is not mistaken for a proven no-write (rotation, R3).
      let produced: HeldOutcome | undefined;
      try {
        const outcome = await withAgentWriteLock(
          store,
          command.id,
          async (signal) => {
            const value =
              command.op === "recheck"
                ? await recheckHeld(table, command.id)
                : command.op === "status" || command.op === "promote"
                  ? await executeHeld(table, store, command, ctx, signal)
                  : command.op === "rotateKey" || command.op === "remove"
                    ? await executeVersionedHeld(table, store, command, ctx, signal)
                    : await executeCreationHeld(table, store, command, ctx, signal);
            produced = value;
            return value;
          },
          { admin: true, establishes: command.op === "status" || command.op === "recheck" || command.op === "remove" },
        );
        return { response: null, outcome };
      } catch (err) {
        // rotateKey and remove: a release failure after the callback produced a
        // committed mutation, or after it already answered an unknown outcome,
        // may be answered only as an unknown outcome with the fence set first,
        // so the remedy survives the release failure.
        if ((command.op === "rotateKey" || command.op === "remove") && (produced?.kind === "mutated" || produced?.kind === "unknown")) {
          markAgentWriteOutcomeUnknown(command.id);
          return { response: unknownOutcomeRefusal() };
        }
        return { response: lockedErrorResponse(err, command.op) };
      }
    };

    let result: { response: Response | null; outcome?: AgentLockOutcome<HeldOutcome> };
    if (creates) {
      // Hold the shared gate before the id lock through verification so
      // participating creates cannot cross an empty-roster decision.
      try {
        const gate = await withKeyLock(store, [CREATION_GATE_NAMESPACE], runLocked, AGENT_LOCK_ATTEMPTS, AGENT_LOCK_WAIT_MS);
        if (gate.kind === "busy") return refusal(503, "agent_busy");
        if (gate.kind === "unavailable") return refusal(503, "agent_lock_unavailable");
        result = gate.value;
      } catch {
        // Gate release can throw after commit.
        return refusal(503, "agent_write_unavailable");
      }
    } else {
      result = await runLocked();
    }
    if (result.response !== null) return result.response;
    const outcome = result.outcome;
    if (outcome === undefined) return refusal(503, "agent_write_unavailable");

    const acquisitionRefusal = lockRefusal(outcome);
    if (acquisitionRefusal !== null) return acquisitionRefusal;

    // Test-only: the key is released here; this pause holds the HTTP response so
    // a test can observe the committed row and run another command meanwhile
    // (the separate visibility case arms this). It follows a successful lock
    // release for every callback that returned, including a refusal or a
    // recheck, and is skipped when the callback threw.
    const afterUnlockPause = txnPausePoint("agent-admin-mutation-after-unlock");
    if (afterUnlockPause) await afterUnlockPause;

    // The held outcome, read field by field: a non-strict build does not narrow
    // this union, so each branch names the variant it handles.
    const value = (outcome as { kind: "done"; value: HeldOutcome }).value;
    if (value.kind === "refused") {
      const refused = value as Extract<HeldOutcome, { kind: "refused" }>;
      return refusal(refused.status, refused.code);
    }
    if (value.kind === "unknown") return unknownOutcomeRefusal();
    if (value.kind === "rechecked") {
      const rechecked = value as Extract<HeldOutcome, { kind: "rechecked" }>;
      return jsonResponse(200, { op: "recheck", fence_cleared: rechecked.fenceCleared, stored: rechecked.stored });
    }
    if (value.kind === "prepared") {
      const prepared = value as Extract<HeldOutcome, { kind: "prepared" }>;
      return jsonResponse(200, prepared.stored);
    }
    if (value.kind === "written") {
      const written = value as Extract<HeldOutcome, { kind: "written" }>;
      return jsonResponse(200, {
        op: command.op,
        update_hashes: [written.key],
        skipped_hashes: [],
        stored: written.stored,
      });
    }
    const mutated = value as Extract<HeldOutcome, { kind: "mutated" }>;
    const body: Record<string, unknown> = {
      op: command.op,
      effect: mutated.effect,
      [mutated.ack]: [command.id],
      skipped_hashes: [],
      stored: mutated.stored,
    };
    // insertAgent alone answers the stored-row version a grant's rollback binds to (2c-i).
    if (command.op === "insertAgent") body.version = mutated.version ?? null;
    // FLAIR_ADMIN_AGENTS makes the signed requests of an id an administrator's, also when its role is not `admin`.
    if (command.op === "restoreAgent") body.configured_admin = configuredAdminAgentIds().has(command.id);
    return jsonResponse(200, body);
  }
}

// An MQTT SUBSCRIBE to this class is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(AgentAdminMutation);
