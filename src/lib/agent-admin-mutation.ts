/**
 * agent-admin-mutation.ts — the typed client for POST /AgentAdminMutation
 * (flair#3489 slice 2a).
 *
 * `flair principal enable/disable/promote` send one command here instead of
 * the operations API's unserialized Agent table write, so the server runs the
 * write under its per-Agent write lock. `flair principal recheck` sends one
 * read-only command here. A disable whose command answers a completed untyped
 * 404/405 may fall back once to the operations API (see
 * src/commands/principal.ts); no other command falls back.
 *
 * Success is confirmed, never assumed. A status/promote answer needs HTTP 200,
 * a JSON object, the requested op, `writeConfirmed` for exactly this id,
 * `update_hashes` exactly `[id]`, no skips, the stored id, the exact requested
 * field and a parseable timestamp. A recheck answer needs the recheck op, a
 * boolean fence verdict, a strict stored id and no error envelope, and does not
 * need a timestamp. The strict acknowledgement arrays are validated before the
 * coercive `writeConfirmed` (src/lib/instance-identity-row.ts); the one-time
 * operations fallback calls the same strict check directly. Any own `error`
 * property refuses, `null` included.
 *
 * A 3xx status is classified as a redirect before the body is read. A non-200
 * answer whose body is a JSON object with an `error` property is the server's
 * typed refusal (a malformed value still refuses); any other completed body —
 * non-JSON text, a JSON scalar or array, an error-free object — is an untyped
 * status (a 404/405, a proxy error page, a 5xx). A non-200 answer whose body
 * cannot be read is a transport error; a 200 whose body cannot be read or is
 * not a JSON object is a malformed success. A request the destination guard
 * refuses is its own outcome and never leaves this process.
 * The caller decides what an untyped answer means; this module never retries
 * and never replays a mutation.
 */
import { adminPassSource } from "./auth-resolve.js";
import { fetchErrorLabel } from "../commands/federation.js";
import { writeConfirmed } from "./instance-identity-row.js";
import { instanceTerminalRestFetcher, type InstanceCredential } from "./instance-credential-send.js";
import { InstanceGuardRefusal } from "./guarded-instance-fetch.js";

/** The default request budget. */
export const AGENT_ADMIN_MUTATION_TIMEOUT_MS = 10_000;

export type AgentAdminMutationCommand =
  | { readonly op: "status"; readonly id: string; readonly status: "active" | "deactivated" }
  | { readonly op: "promote"; readonly id: string; readonly defaultTrustTier: "endorsed" | "corroborated" | "unverified" }
  | { readonly op: "recheck"; readonly id: string };

/** One POST's classified outcome. */
export type AgentAdminMutationPostResult =
  | { readonly kind: "ok"; readonly body: Record<string, unknown> }
  | { readonly kind: "typed_error"; readonly status: number; readonly code: string; readonly remedy?: string }
  | { readonly kind: "untyped_status"; readonly status: number }
  | { readonly kind: "redirect"; readonly status: number }
  | { readonly kind: "transport_error"; readonly reason: string }
  | { readonly kind: "not_sent" }
  | { readonly kind: "malformed_success"; readonly status: number };

export interface PostAgentAdminMutationOptions {
  /** The served origin the command is POSTed to, port preserved, no trailing slash. */
  readonly httpUrl: string;
  /** The ops endpoint, for the credential guard's endpoint pair only. */
  readonly opsUrl: string;
  readonly adminUser: string;
  readonly adminPass: string;
  readonly command: AgentAdminMutationCommand;
  readonly timeoutMs?: number;
}

/**
 * A response body read: a JSON object, a completed body that is not a JSON
 * object (non-JSON text, a JSON scalar or an array), or a failure while
 * reading. The three are never conflated: a failed read cannot authorize a
 * fallback, and a JSON object carrying an `error` property is a refusal even
 * when its value is malformed.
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
    // neither a connection failure nor an unknown outcome.
    if (err instanceof InstanceGuardRefusal) return { kind: "not_sent" };
    return { kind: "transport_error", reason: fetchErrorLabel(err) };
  }

  if (res.status >= 300 && res.status < 400) return { kind: "redirect", status: res.status };
  if (res.status !== 200) {
    const read = await readResponseBody(res);
    if (read.kind === "read_failed") return { kind: "transport_error", reason: read.reason };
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
  if (result == null || typeof result !== "object" || Array.isArray(result)) return false;
  const body = result as Record<string, unknown>;
  if (hasOwnError(body)) return false;
  const updated = body.update_hashes;
  if (!Array.isArray(updated) || updated.length !== 1 || updated[0] !== id) return false;
  const skipped = body.skipped_hashes;
  return Array.isArray(skipped) && skipped.length === 0;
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
 * status, error code, verbs) table. An entry stays here only while a server
 * test asserts the row is unchanged for it and every server site that emits it
 * answers before any commit can begin: before staging, or, for
 * `409 stored_row_changed`, by aborting a staged write inside the owned
 * transaction. Upstream caller policy can answer further codes before
 * command parsing; those are not listed here. `agent_busy`,
 * `agent_lookup_failed` and `agent_write_unavailable` are deliberately absent:
 * each has an emit site after a write was staged or committed, so they mean the
 * outcome is not confirmed. They remain in the diagnostic vocabulary below.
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
  { status: 400, code: "invalid_agent_id", verbs: ["status", "promote", "recheck"] },
  { status: 401, code: "authentication required", verbs: ["status", "promote", "recheck"] },
  { status: 403, code: "forbidden", verbs: ["status", "promote", "recheck"] },
  { status: 404, code: "agent_not_found", verbs: ["status", "promote", "recheck"] },
  { status: 403, code: "surface_principal_dormant", verbs: ["promote"] },
  { status: 403, code: "principal_policy_invalid", verbs: ["promote"] },
  { status: 409, code: "stored_row_changed", verbs: ["status", "promote"] },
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
 * codes (such as `principal_policy_unavailable`). A diagnostic prints a code
 * only from this list; anything else (an upstream policy code, a proxy's error
 * page, a malformed envelope) is reported as "unrecognized code" instead of
 * echoing supplied text.
 */
const SERVER_REFUSAL_CODES: ReadonlyArray<string> = [
  "invalid_agent_command",
  "invalid_agent_id",
  "authentication required",
  "forbidden",
  "agent_not_found",
  "surface_principal_dormant",
  "principal_policy_invalid",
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
