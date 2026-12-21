/**
 * agent-admin-mutation.ts — the typed client for POST /AgentAdminMutation
 * (flair#3489 slice 2a).
 *
 * `flair principal enable/disable/promote/recheck` send one command here
 * instead of the operations API's unserialized Agent table write, so the
 * server runs the write under its per-Agent write lock. A disable against a
 * server older than this CLI may still fall back once to the operations API
 * (see src/commands/principal.ts); no other command falls back.
 *
 * Success is confirmed, never assumed. A status/promote answer needs HTTP 200,
 * a JSON object, the requested op, `writeConfirmed` for exactly this id,
 * `update_hashes` exactly `[id]`, no skips, the stored id, the exact requested
 * field and a parseable timestamp. A recheck answer needs the recheck op, a
 * boolean fence verdict, a strict stored id and no error envelope, and does not
 * need a timestamp. The strict acknowledgement arrays are validated before the
 * coercive `writeConfirmed` (src/lib/instance-identity-row.ts), and any own
 * `error` property refuses, `null` included.
 *
 * A non-200 answer whose JSON body has an `error` property is the server's
 * typed refusal (a malformed value still refuses); any error-free non-JSON or
 * JSON body is an untyped status (an older server's 404/405, a proxy error
 * page, a 5xx), and a body that cannot be read is a transport error. The
 * caller decides what an untyped answer means; this module never retries and
 * never replays a mutation.
 */
import { adminPassSource } from "./auth-resolve.js";
import { fetchErrorLabel } from "../commands/federation.js";
import { writeConfirmed } from "./instance-identity-row.js";
import { instanceTerminalRestFetcher, type InstanceCredential } from "./instance-credential-send.js";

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
 * A response body read: a JSON object, a completed non-JSON body, or a
 * transport failure while reading. The three are never conflated: a failed
 * read cannot authorize a fallback, and a JSON object carrying an `error`
 * property is a refusal even when its value is malformed.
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
 * Validate a 200 response body against the command it answers. Every check is
 * exact: no coercion, no extra acknowledgement shapes.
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
  const updated = result.update_hashes;
  if (!Array.isArray(updated) || updated.length !== 1 || updated[0] !== command.id) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  const skipped = result.skipped_hashes;
  if (!Array.isArray(skipped) || skipped.length !== 0) {
    return { ok: false, reason: "the response reports skipped rows" };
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
 * The refusals that prove nothing was written: a closed (HTTP status, error
 * code, verbs) table. An entry is here only when every server site that emits
 * that pair answers before its command can reach a staged write, and a server
 * test asserts the row is unchanged for it (the table in the PR body names
 * each site and its test).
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
  { status: 503, code: "agent_busy", verbs: ["status", "promote", "recheck"] },
  { status: 503, code: "agent_lookup_failed", verbs: ["status", "promote", "recheck"] },
  { status: 503, code: "agent_write_unavailable", verbs: ["status", "promote", "recheck"] },
  { status: 409, code: "stored_row_changed", verbs: ["status", "promote"] },
];

/** Whether this refusal pair, for this command, proves no write began. */
export function isKnownNoWrite(
  op: AgentAdminMutationCommand["op"],
  status: number,
  code: string,
): boolean {
  return KNOWN_NO_WRITE.some((pair) => pair.status === status && pair.code === code && pair.verbs.includes(op));
}

/**
 * The refusal codes this endpoint can answer. A diagnostic prints a code only
 * from this list; anything else (a proxy's error page, a malformed envelope) is
 * reported as "unrecognized code" instead of echoing supplied text.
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
