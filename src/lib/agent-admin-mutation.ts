/**
 * agent-admin-mutation.ts — the typed client for POST /AgentAdminMutation
 * (flair#3489 slice 2a).
 *
 * After destination approval, the CLI sends status and promotion commands
 * here so the server writes under its per-Agent lock. Recheck is read-only.
 * A disable whose command answers a completed untyped
 * 404/405 may fall back to the operations API (see
 * src/commands/principal.ts); no other command falls back.
 *
 * Success is confirmed, never assumed. A status/promote answer needs HTTP 200,
 * a JSON object, the requested op, `writeConfirmed` for exactly this id,
 * `update_hashes` exactly `[id]`, no skips, the stored id, the exact requested
 * field and a parseable timestamp. A recheck answer needs the recheck op, a
 * boolean fence verdict, a strict stored id and no error envelope, and does not
 * need a timestamp. The strict acknowledgement arrays are validated before the
 * coercive `writeConfirmed` (src/lib/instance-identity-row.ts); the
 * operations fallback calls the same strict check directly. Any own `error`
 * property refuses, `null` included.
 *
 * For non-200 responses outside 3xx, an own `error` marks a typed refusal,
 * even if malformed. Outside 3xx, an unreadable non-200 body is a transport
 * error. An unreadable 200 body is a malformed success.
 * The caller decides what an untyped answer means; this module never retries
 * and never replays a mutation.
 */
import { isValidAgentId } from "./agent-id-rule.js";
import { adminPassSource } from "./auth-resolve.js";
import { isDeepStrictEqual } from "node:util";
import { fetchErrorLabel } from "../commands/federation.js";
import { writeConfirmed } from "./instance-identity-row.js";
import { instanceTerminalRestFetcher, type InstanceCredential } from "./instance-credential-send.js";
import { InstanceGuardRefusal } from "./guarded-instance-fetch.js";

/** The default request budget. */
export const AGENT_ADMIN_MUTATION_TIMEOUT_MS = 10_000;

/** The `prepare` purposes this CLI implements: provisioning, rotation, removal, the MCP client grant, the IdP principal and the restore of an archived agent. */
export type AgentPreparePurpose = "bootstrap" | "agentAdd" | "addPrincipal" | "idpPrincipal" | "rotateKey" | "remove" | "mcpGrant" | "restoreAgent";

/** The closed creation command shapes (2b-i). */
export type AgentAdminMutationCommand =
  | { readonly op: "status"; readonly id: string; readonly status: "active" | "deactivated" }
  | { readonly op: "promote"; readonly id: string; readonly defaultTrustTier: "endorsed" | "corroborated" | "unverified" }
  | { readonly op: "recheck"; readonly id: string }
  | { readonly op: "prepare"; readonly id: string; readonly for: AgentPreparePurpose }
  | { readonly op: "insertAgent"; readonly id: string; readonly mode: "bootstrap" | "ordinary" | "mcpClient"; readonly publicKey: string }
  | { readonly op: "rotateKey"; readonly id: string; readonly expectedVersion: string; readonly publicKey: string }
  | { readonly op: "remove"; readonly id: string; readonly expectedVersion: string; readonly expectedPublicKey?: string }
  | {
      readonly op: "addPrincipal";
      readonly id: string;
      readonly kind: "agent" | "human";
      readonly name: string;
      readonly admin: boolean;
      readonly defaultTrustTier: "endorsed" | "corroborated" | "unverified";
      readonly runtime: string | null;
      readonly publicKey: string;
    }
  | {
      readonly op: "insertIdpPrincipal";
      readonly id: string;
      readonly kind: "agent" | "human";
      readonly idpProvider: string;
      readonly idpSubject: string;
    };

/** One POST's classified outcome. */
export type AgentAdminMutationPostResult =
  | { readonly kind: "ok"; readonly body: Record<string, unknown> }
  | { readonly kind: "typed_error"; readonly status: number; readonly code: string; readonly remedy?: string }
  | { readonly kind: "untyped_status"; readonly status: number }
  | { readonly kind: "redirect"; readonly status: number }
  | { readonly kind: "transport_error"; readonly reason: string; readonly status?: number }
  | { readonly kind: "not_sent"; readonly remedy: string; readonly refusal: string; readonly reason: string }
  | { readonly kind: "malformed_success"; readonly status: number };

export interface PostAgentAdminMutationOptions {
  /** The served origin the command is POSTed to. */
  readonly httpUrl: string;
  /** The ops endpoint, for the credential guard's endpoint pair only. */
  readonly opsUrl: string;
  readonly adminUser: string;
  readonly adminPass: string;
  readonly command: AgentAdminMutationCommand;
  readonly timeoutMs?: number;
}

/**
 * Keep failed reads distinct from completed bodies so an interrupted
 * response cannot authorize fallback.
 */
type ResponseBody =
  | { readonly kind: "json"; readonly value: Record<string, unknown> }
  | { readonly kind: "non_json" }
  | { readonly kind: "read_failed"; readonly reason: string };

async function readResponseBody(res: Response): Promise<ResponseBody> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    return { kind: "read_failed", reason: fetchErrorLabel(err) };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "non_json" };
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) return { kind: "non_json" };
  return { kind: "json", value: value as Record<string, unknown> };
}

/** The refusal code of an error envelope; a malformed value still refuses. */
function typedErrorCode(body: Record<string, unknown>): string {
  const code = body.error;
  return typeof code === "string" && code.length > 0 ? code : "unrecognized_error";
}

/** POST one command; never follow a redirect and never replay. */
export async function postAgentAdminMutation(opts: PostAgentAdminMutationOptions): Promise<AgentAdminMutationPostResult> {
  const credential: InstanceCredential = {
    scheme: "basic",
    user: opts.adminUser,
    secret: opts.adminPass,
    source: adminPassSource(opts.adminPass),
  };
  const send = instanceTerminalRestFetcher({ httpUrl: opts.httpUrl, opsUrl: opts.opsUrl }, credential);
  const url = `${opts.httpUrl.replace(/\/+$/, "")}/AgentAdminMutation`;

  let res: Response;
  try {
    res = await send(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts.command),
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? AGENT_ADMIN_MUTATION_TIMEOUT_MS),
    });
  } catch (err) {
    // A guard refusal happens before the request leaves this process: it is
    // neither a connection failure nor an unknown outcome. `reason` is the
    // refusal's actor and state; `remedy` is kept apart for callers that
    // print their own next step.
    if (err instanceof InstanceGuardRefusal) {
      return { kind: "not_sent", remedy: err.remedy, refusal: err.message, reason: `${err.actor} ${err.state}` };
    }
    return { kind: "transport_error", reason: fetchErrorLabel(err) };
  }

  if (res.status >= 300 && res.status < 400) return { kind: "redirect", status: res.status };
  if (res.status !== 200) {
    const read = await readResponseBody(res);
    if (read.kind === "read_failed") return { kind: "transport_error", reason: read.reason, status: res.status };
    if (read.kind === "json" && Object.prototype.hasOwnProperty.call(read.value, "error")) {
      const remedy = typeof read.value.remedy === "string" ? read.value.remedy : undefined;
      return { kind: "typed_error", status: res.status, code: typedErrorCode(read.value), remedy };
    }
    return { kind: "untyped_status", status: res.status };
  }
  const read = await readResponseBody(res);
  if (read.kind !== "json") return { kind: "malformed_success", status: res.status };
  return { kind: "ok", body: read.value };
}

/** The confirmed stored row of a successful response. */
export type AgentAdminMutationStored = Record<string, unknown>;

export type AgentAdminMutationVerdict =
  | { readonly ok: true; readonly stored: AgentAdminMutationStored }
  | { readonly ok: false; readonly reason: string };

/** Any own `error` property refuses, whatever its value (null included). */
function hasOwnError(body: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(body, "error");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Whether a Harper write result strictly acknowledges exactly `id`: an object
 * with no own `error`, `update_hashes` exactly `[id]`, and `skipped_hashes`
 * exactly `[]`. No coercion, so a nested array, an extra id or an element whose
 * string conversion throws is a refusal rather than an acknowledgement. Shared
 * by the endpoint validator and the operations fallback.
 */
export function strictUpdateAcknowledgement(result: unknown, id: string): boolean {
  return strictAcknowledgement(result, "update_hashes", id);
}

/** The strict one-id, no-skip acknowledgement of `key` for exactly `id`. */
function strictAcknowledgement(result: unknown, key: "inserted_hashes" | "update_hashes" | "deleted_hashes", id: string): boolean {
  if (result == null || typeof result !== "object" || Array.isArray(result)) return false;
  const body = result as Record<string, unknown>;
  if (hasOwnError(body)) return false;
  const hashes = body[key];
  if (!Array.isArray(hashes) || hashes.length !== 1 || hashes[0] !== id) return false;
  const skipped = body.skipped_hashes;
  return Array.isArray(skipped) && skipped.length === 0;
}

/** A valid stored timestamp: a non-empty string that parses. */
function validTimestamp(value: unknown): boolean {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

/** The `prepare` answer's verdict, carrying the mode the CLI freezes. */
export type AgentPrepareVerdict =
  | { readonly verdict: "prepared"; readonly mode: "bootstrap" | "ordinary" | null; readonly version: string | null }
  | { readonly verdict: "invalid"; readonly reason: string };

/**
 * Validate one `prepare` answer for the request this CLI built and checked
 * locally: exact op, purpose, id, protocol 1, the mode the purpose allows and
 * `version:null` for a creation purpose (rotation carries a stored version
 * instead).
 */
export function verifyAgentPrepareBody(body: unknown, command: Extract<AgentAdminMutationCommand, { op: "prepare" }>): AgentPrepareVerdict {
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    return { verdict: "invalid" as const, reason: "the response is not a JSON object" };
  }
  const result = body as Record<string, unknown>;
  if (hasOwnError(result)) return { verdict: "invalid" as const, reason: "the response reports an error alongside success" };
  if (result.op !== "prepare") return { verdict: "invalid" as const, reason: "the response names a different operation" };
  if (result.for !== command.for) return { verdict: "invalid" as const, reason: "the response names a different purpose" };
  if (result.id !== command.id) return { verdict: "invalid" as const, reason: "the response names a different id" };
  if (result.protocol !== 1) return { verdict: "invalid" as const, reason: "the response names a different protocol" };
  if (command.for === "rotateKey" || command.for === "remove") {
    if (result.mode !== null) return { verdict: "invalid" as const, reason: "the response names a creation mode for this purpose" };
    if (!isNonEmptyString(result.version)) {
      return { verdict: "invalid" as const, reason: "the response carries no stored version" };
    }
    return { verdict: "prepared" as const, mode: null, version: result.version };
  }
  if (result.version !== null) return { verdict: "invalid" as const, reason: "the response carries a version this purpose has none" };
  const mode = result.mode;
  if (command.for === "mcpGrant") {
    return mode === "mcpClient"
      ? { verdict: "prepared" as const, mode: null, version: null }
      : { verdict: "invalid" as const, reason: "the response does not name the machine-client mode for a grant" };
  }
  if (command.for === "addPrincipal" || command.for === "idpPrincipal" || command.for === "restoreAgent") {
    return mode === null ? { verdict: "prepared" as const, mode: null, version: null } : { verdict: "invalid" as const, reason: "the response names a creation mode for a write-back purpose" };
  }
  if (mode !== "bootstrap" && mode !== "ordinary") {
    return { verdict: "invalid" as const, reason: "the response names no creation mode" };
  }
  if (command.for === "bootstrap" && mode !== "bootstrap") {
    return { verdict: "invalid" as const, reason: "the response does not name bootstrap for a bootstrap request" };
  }
  return { verdict: "prepared" as const, mode, version: null };
}

/**
 * Validate a 200 response body against the command it answers. The fields this
 * check reads are exact (no coercion, no alternative acknowledgement shapes),
 * while other properties in the body are ignored; the coercive
 * `writeConfirmed` runs after the strict acknowledgement check as a second
 * reader of the same two arrays.
 */
export function verifyAgentAdminMutationBody(
  body: unknown,
  command: AgentAdminMutationCommand,
): AgentAdminMutationVerdict {
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, reason: "the response is not a JSON object" };
  }
  const result = body as Record<string, unknown>;
  if (hasOwnError(result)) return { ok: false, reason: "the response reports an error alongside success" };
  if (result.op !== command.op) return { ok: false, reason: "the response names a different operation" };

  if (command.op === "recheck") return verifyRecheckBody(result, command);
  if (command.op === "prepare") return verifyPrepareAsMutationVerdict(result, command);
  if (command.op === "insertAgent" || command.op === "addPrincipal" || command.op === "insertIdpPrincipal") {
    const ack = result.effect === "inserted" ? "inserted_hashes" : "update_hashes";
    if (Object.keys(result).some((key) => key.endsWith("_hashes") && key !== ack && key !== "skipped_hashes")) {
      return { ok: false, reason: "the response carries competing acknowledgements" };
    }
  }
  if (command.op === "insertAgent") return verifyInsertAgentBody(result, command);
  if (command.op === "addPrincipal") return verifyAddPrincipalBody(result, command);
  if (command.op === "insertIdpPrincipal") return verifyIdpPrincipalBody(result, command);
  if (command.op === "rotateKey") return verifyRotateKeyBody(result, command);
  if (command.op === "remove") return verifyRemoveBody(result, command);

  // The strict acknowledgements come FIRST: the shared helper coerces, and a
  // malformed element whose string conversion throws must be a refusal, never
  // an exception.
  if (!strictUpdateAcknowledgement(result, command.id)) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  if (!writeConfirmed(result, "update_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's update" };
  }
  return verifyStored(result.stored, command);
}

/**
 * The recheck response: the right op, a boolean fence verdict, no error
 * envelope, and a strict stored id. A recheck writes nothing, so it does not
 * require the written-row acknowledgement or an `updatedAt` (optional in
 * schemas/agent.graphql).
 */
function verifyRecheckBody(result: Record<string, unknown>, command: AgentAdminMutationCommand): AgentAdminMutationVerdict {
  if (result.op !== "recheck") return { ok: false, reason: "the response names a different operation" };
  if (typeof result.fence_cleared !== "boolean") return { ok: false, reason: "the response has no fence verdict" };
  if (hasOwnError(result)) return { ok: false, reason: "the response reports an error alongside success" };
  const stored = result.stored;
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  return { ok: true, stored: row };
}

/** The mutation verdict of a `prepare` body (`{ok,stored}` callers of the shared entry point use). */
function verifyPrepareAsMutationVerdict(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "prepare" }>,
): AgentAdminMutationVerdict {
  const verdict = verifyAgentPrepareBody(result, command);
  if (verdict.verdict === "prepared") return { ok: true, stored: { ...result } };
  return { ok: false, reason: verdict.reason };
}

function validCreationFields(row: Record<string, unknown>, extras: ReadonlyArray<"role" | "runtime">): boolean {
  const home = row.originatorInstanceId;
  if (!Object.hasOwn(row, "originatorInstanceId") || !(home === null || isNonEmptyString(home))) return false;
  if (!validTimestamp(row.createdAt) || row.updatedAt !== row.createdAt) return false;
  const allowed = ["id", "name", "displayName", "type", "kind", "status", "admin", "defaultTrustTier",
    "publicKey", "createdAt", "updatedAt", "originatorInstanceId", "__createdtime__", "__updatedtime__"];
  for (const field of extras) allowed.push(field);
  return Object.keys(row).every((key) => allowed.includes(key));
}

/** The `insertAgent` success shape: one inserted id, the whole seed row, exact values. */
function verifyInsertAgentBody(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "insertAgent" }>,
): AgentAdminMutationVerdict {
  if (result.effect !== "inserted") return { ok: false, reason: "the response reports a different effect" };
  if (!strictAcknowledgement(result, "inserted_hashes", command.id)) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  if (!writeConfirmed(result, "inserted_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's insert" };
  }
  const stored = result.stored;
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  if (row.publicKey !== command.publicKey) return { ok: false, reason: "the stored row names a different public key" };
  if (row.name !== command.id || row.displayName !== command.id) {
    return { ok: false, reason: "the stored row does not carry the agent id as its name" };
  }
  if (row.type !== "agent" || row.kind !== "agent") return { ok: false, reason: "the stored row is not an agent" };
  if (row.status !== "active") return { ok: false, reason: "the stored row is not active" };
  if (row.admin !== false || row.defaultTrustTier !== "unverified") {
    return { ok: false, reason: "the stored row does not carry the seed defaults" };
  }
  // The machine-client mode alone carries a server-set runtime, and it must be
  // "headless"; every other mode refuses one (2c-i R-K1).
  const mcpClient = command.mode === "mcpClient";
  if (mcpClient ? row.runtime !== "headless" : Object.hasOwn(row, "runtime")) {
    return { ok: false, reason: "the stored row does not carry the mode's runtime" };
  }
  if (!validCreationFields(row, mcpClient ? ["runtime"] : [])) {
    return { ok: false, reason: "invalid creation fields" };
  }
  return { ok: true, stored: row };
}

/**
 * The `addPrincipal` success shape: an insert acknowledges the whole creation
 * row; a write-back acknowledges the id and carries the allow-listed fields it
 * set, never a key, creation time or home.
 */
function verifyAddPrincipalBody(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "addPrincipal" }>,
): AgentAdminMutationVerdict {
  const stored = result.stored;
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  if (result.effect === "inserted") {
    if (!strictAcknowledgement(result, "inserted_hashes", command.id)) {
      return { ok: false, reason: "the response does not acknowledge exactly this id" };
    }
    if (!writeConfirmed(result, "inserted_hashes", command.id)) {
      return { ok: false, reason: "the response does not confirm this id's insert" };
    }
    if (row.publicKey !== command.publicKey) return { ok: false, reason: "the stored row names a different public key" };
    if (row.name !== command.name || row.displayName !== command.name) {
      return { ok: false, reason: "the stored row does not carry the requested name" };
    }
    if (row.kind !== command.kind) return { ok: false, reason: "the stored row names a different kind" };
    if (row.type !== (command.kind === "human" ? "human" : "agent")) {
      return { ok: false, reason: "the stored row names a different type" };
    }
    if (row.status !== "active") return { ok: false, reason: "the stored row is not active" };
    if (row.admin !== command.admin) return { ok: false, reason: "the stored row does not carry the requested admin mirror" };
    if (row.role !== (command.admin ? "admin" : "agent")) {
      return { ok: false, reason: "the stored row does not carry the requested role" };
    }
    if (row.defaultTrustTier !== command.defaultTrustTier) {
      return { ok: false, reason: "the stored row does not carry the requested trust tier" };
    }
    if (row.runtime !== command.runtime) return { ok: false, reason: "the stored row does not carry the requested runtime" };
    if (!validCreationFields(row, ["role", "runtime"])) {
      return { ok: false, reason: "invalid creation fields" };
    }
    return { ok: true, stored: row };
  }
  if (result.effect === "updated") {
    if (!strictAcknowledgement(result, "update_hashes", command.id)) {
      return { ok: false, reason: "the response does not acknowledge exactly this id" };
    }
    if (!writeConfirmed(result, "update_hashes", command.id)) {
      return { ok: false, reason: "the response does not confirm this id's update" };
    }
    const expected: Record<string, unknown> = {
      name: command.name,
      displayName: command.name,
      kind: command.kind,
      type: command.kind === "human" ? "human" : "agent",
      status: "active",
      defaultTrustTier: command.defaultTrustTier,
      role: command.admin ? "admin" : "agent",
      admin: command.admin,
      runtime: command.runtime,
    };
    for (const [field, value] of Object.entries(expected)) {
      if (!Object.hasOwn(row, field) || !isDeepStrictEqual(row[field], value)) {
        return { ok: false, reason: `the stored row does not carry the requested ${field}` };
      }
    }
    if (Object.keys(row).some((field) => field !== "id" && field !== "updatedAt" && !Object.hasOwn(expected, field))) {
      return { ok: false, reason: "unexpected write-back field" };
    }
    if (!validTimestamp(row.updatedAt)) return { ok: false, reason: "the stored row has no valid timestamp" };
    return { ok: true, stored: row };
  }
  return { ok: false, reason: "the response reports a different effect" };
}
/**
 * The `insertIdpPrincipal` success shape: one inserted id and the whole row the
 * server builds from the command, `validCreationFields(row, [])` covering
 * home, times and unexpected fields.
 */
function verifyIdpPrincipalBody(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "insertIdpPrincipal" }>,
): AgentAdminMutationVerdict {
  if (result.effect !== "inserted") return { ok: false, reason: "the response reports a different effect" };
  if (!strictAcknowledgement(result, "inserted_hashes", command.id)) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  if (!writeConfirmed(result, "inserted_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's insert" };
  }
  const stored = result.stored;
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  if (row.name !== command.id || row.displayName !== command.id) {
    return { ok: false, reason: "the stored row does not carry the agent id as its name" };
  }
  if (row.kind !== command.kind || row.type !== command.kind) {
    return { ok: false, reason: "the stored row names a different kind" };
  }
  if (row.status !== "active") return { ok: false, reason: "the stored row is not active" };
  if (row.publicKey !== `idp:${command.idpProvider}:${command.idpSubject}`) {
    return { ok: false, reason: "the stored row names a different public key" };
  }
  if (row.admin !== false || row.defaultTrustTier !== "endorsed") {
    return { ok: false, reason: "the stored row does not carry the IdP principal defaults" };
  }
  if (!validCreationFields(row, [])) {
    return { ok: false, reason: "invalid creation fields" };
  }
  return { ok: true, stored: row };
}

/** The `rotateKey` success shape: one updated id, the stored key and timestamp. */
function verifyRotateKeyBody(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "rotateKey" }>,
): AgentAdminMutationVerdict {
  if (result.effect !== "updated") return { ok: false, reason: "the response reports a different effect" };
  if (Object.keys(result).some((key) => key.endsWith("_hashes") && key !== "update_hashes" && key !== "skipped_hashes")) {
    return { ok: false, reason: "the response carries competing acknowledgements" };
  }
  if (!strictUpdateAcknowledgement(result, command.id)) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  if (!writeConfirmed(result, "update_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's update" };
  }
  const stored = result.stored;
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  if (row.publicKey !== command.publicKey) return { ok: false, reason: "the stored row names a different public key" };
  if (!isNonEmptyString(row.updatedAt) || Number.isNaN(Date.parse(row.updatedAt))) {
    return { ok: false, reason: "the stored row has no valid timestamp" };
  }
  return { ok: true, stored: row };
}

/** The `remove` success shape: one deleted id, no skips, no competing
 *  acknowledgement and no stored row. */
function verifyRemoveBody(
  result: Record<string, unknown>,
  command: Extract<AgentAdminMutationCommand, { op: "remove" }>,
): AgentAdminMutationVerdict {
  if (result.effect !== "deleted") return { ok: false, reason: "the response reports a different effect" };
  if (Object.keys(result).some((key) => key.endsWith("_hashes") && key !== "deleted_hashes" && key !== "skipped_hashes")) {
    return { ok: false, reason: "the response carries competing acknowledgements" };
  }
  if (!strictAcknowledgement(result, "deleted_hashes", command.id)) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  if (!writeConfirmed(result, "deleted_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's deletion" };
  }
  if (result.stored !== null) return { ok: false, reason: "the response carries a stored row for a deleted agent" };
  return { ok: true, stored: {} };
}

/** The stored-row half of the check: exact id, exact requested field, valid timestamp. */
function verifyStored(stored: unknown, command: AgentAdminMutationCommand): AgentAdminMutationVerdict {
  if (stored == null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, reason: "the response has no stored row" };
  }
  const row = stored as Record<string, unknown>;
  if (row.id !== command.id) return { ok: false, reason: "the stored row names a different id" };
  if (command.op === "status" && row.status !== command.status) {
    return { ok: false, reason: `the stored status is not ${command.status}` };
  }
  if (command.op === "promote" && row.defaultTrustTier !== command.defaultTrustTier) {
    return { ok: false, reason: `the stored trust tier is not ${command.defaultTrustTier}` };
  }
  if (!isNonEmptyString(row.updatedAt) || Number.isNaN(Date.parse(row.updatedAt))) {
    return { ok: false, reason: "the stored row has no valid timestamp" };
  }
  return { ok: true, stored: row };
}

/**
 * The refusals that prove this command committed no change: a closed (HTTP
 * status, error code, verbs) table. Each listed refusal has server-test evidence
 * that the requested change did not take effect. Depending on the case, tests
 * check the requested field, the full row, continued absence, or rollback
 * while preserving a competing change. The command refuses before staging or
 * aborts its staged write before commit. Upstream caller policy can answer further codes before
 * command parsing; those are not listed here. `agent_busy`,
 * `agent_lookup_failed` and `agent_write_unavailable` are deliberately absent:
 * each has an emit site after a write was staged or committed, so they mean the
 * outcome is not confirmed. `agent_lock_unavailable` is listed for
 * `insertAgent` and `insertIdpPrincipal`: a store that cannot take the creation
 * gate's lock answers it before the basis read, so no row is written. The other
 * three remain in the diagnostic vocabulary below.
 *
 * `409 stored_row_changed` is included: the late confirmation raises it only
 * inside the owned transaction, which aborts, and a change error raised after
 * the commit applies answers `503 write_outcome_unknown` instead. That is why
 * `503 write_outcome_unknown` is never in this table: it means the write may
 * have landed.
 */
export const KNOWN_NO_WRITE: ReadonlyArray<{
  readonly status: number;
  readonly code: string;
  readonly verbs: ReadonlyArray<AgentAdminMutationCommand["op"]>;
}> = [
  { status: 400, code: "invalid_agent_command", verbs: ["status", "promote", "recheck"] },
  { status: 400, code: "invalid_agent_id", verbs: ["status", "promote", "recheck", "rotateKey", "remove"] },
  { status: 400, code: "invalid_idp_identity", verbs: ["insertIdpPrincipal"] },
  { status: 401, code: "authentication required", verbs: ["status", "promote", "recheck", "prepare", "insertAgent", "addPrincipal", "insertIdpPrincipal", "rotateKey", "remove"] },
  { status: 403, code: "forbidden", verbs: ["status", "promote", "recheck", "prepare", "insertAgent", "addPrincipal", "insertIdpPrincipal", "rotateKey", "remove"] },
  { status: 404, code: "agent_not_found", verbs: ["status", "promote", "recheck", "prepare", "rotateKey", "remove"] },
  { status: 403, code: "surface_principal_dormant", verbs: ["promote", "prepare", "addPrincipal", "rotateKey"] },
  { status: 403, code: "principal_policy_invalid", verbs: ["promote", "prepare", "addPrincipal", "rotateKey"] },
  { status: 409, code: "stored_row_changed", verbs: ["status", "promote", "insertAgent", "addPrincipal", "insertIdpPrincipal", "rotateKey", "remove"] },
  { status: 409, code: "bootstrap_roster_not_empty", verbs: ["prepare", "insertAgent"] },
  { status: 409, code: "agent_already_exists", verbs: ["insertAgent", "insertIdpPrincipal"] },
  { status: 409, code: "originator_instance_immutable", verbs: ["addPrincipal"] },
  // R6: both are answered before a create is staged, each with its server test.
  { status: 503, code: "agent_lock_unavailable", verbs: ["insertAgent", "insertIdpPrincipal"] },
  { status: 503, code: "principal_roster_unreadable", verbs: ["insertAgent"] },
];

/** Whether this refusal pair, for this command, proves the command committed no change. */
export function isKnownNoWrite(
  op: AgentAdminMutationCommand["op"],
  status: number,
  code: string,
): boolean {
  return KNOWN_NO_WRITE.some((pair) => pair.status === status && pair.code === code && pair.verbs.includes(op));
}

/**
 * The endpoint's own refusal codes. Upstream caller policy can answer other
 * codes (such as `principal_policy_unavailable`). HTTP error diagnostics
 * use "unrecognized code" for typed errors outside this list.
 */
const SERVER_REFUSAL_CODES: ReadonlyArray<string> = [
  "invalid_agent_command",
  "invalid_agent_id",
  "invalid_idp_identity",
  "authentication required",
  "forbidden",
  "agent_not_found",
  "surface_principal_dormant",
  "principal_policy_invalid",
  "bootstrap_roster_not_empty",
  "agent_already_exists",
  "originator_instance_immutable",
  "principal_roster_unreadable",
  "agent_busy",
  "agent_lookup_failed",
  "agent_write_unavailable",
  "agent_lock_unavailable",
  "stored_row_changed",
  "write_outcome_unknown",
];

/** Whether a code is one this endpoint is known to answer. */
export function isServerRefusalCode(code: string): boolean {
  return SERVER_REFUSAL_CODES.includes(code);
}

export function prepareRequestProblem(command: unknown): string | null {
  if (command == null || typeof command !== "object" || Array.isArray(command)) return "the request is not an object";
  const body = command as Record<string, unknown>;
  if (Object.keys(body).sort().join(",") !== "for,id,op") return "the request is not the closed prepare shape";
  if (body.op !== "prepare") return "the request is not a prepare command";
  if (typeof body.id !== "string" || body.id.length === 0) return "the request has an invalid id";
  if (body.for !== "bootstrap" && body.for !== "agentAdd" && body.for !== "addPrincipal" && body.for !== "idpPrincipal" && body.for !== "rotateKey" && body.for !== "remove" && body.for !== "mcpGrant" && body.for !== "restoreAgent") {
    return "the request names an unimplemented purpose";
  }
  // Removal accepts any exact nonempty string id (R7); the server refuses an
  // empty one, which the check above already covers.
  if (body.for === "remove") return null;
  if (!isValidAgentId(body.id)) return "the request has an invalid id";
  return null;
}

/** Upgrade classification for a locally validated preparation (R2), without a fallback write. */
export function isServerUpgradeAnswer(result: AgentAdminMutationPostResult): boolean {
  if (result.kind === "typed_error" && result.status === 400 && result.code === "invalid_agent_command") return true;
  return result.kind === "untyped_status" && (result.status === 404 || result.status === 405);
}
