/**
 * agent-admin-mutation.ts — the typed client for POST /AgentAdminMutation
 * (flair#3489 slice 2a).
 *
 * `flair principal enable/disable/promote/recheck` send one command here
 * instead of the operations API's unserialized Agent table write, so the
 * server runs the write under its per-Agent write lock. The server is the
 * only writer: there is no raw fallback that would bypass serialization.
 *
 * Success is confirmed, never assumed: HTTP 200, a JSON object, the requested
 * op, `writeConfirmed` for exactly this id, `update_hashes` exactly `[id]`, no
 * skips, the stored id, the exact requested field and a parseable timestamp.
 * `writeConfirmed` alone coerces to string (src/lib/instance-identity-row.ts),
 * so the strict array check is separate.
 *
 * A non-200 answer with a JSON body carrying a string `error` is the server's
 * typed refusal; anything else is untyped (an older server's 404/405, a proxy
 * error page, a 5xx). The caller decides what an untyped answer means; this
 * module never retries and never replays a mutation.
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

/** A JSON object body, or null when the body is not one. */
async function readJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** The typed refusal code of a body, or null when the body is not `{"error":"..."}`. */
function typedErrorCode(body: Record<string, unknown> | null): string | null {
  const code = body?.error;
  return typeof code === "string" && code.length > 0 ? code : null;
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
    const body = await readJsonObject(res);
    const code = typedErrorCode(body);
    if (code === null) return { kind: "untyped_status", status: res.status };
    const remedy = typeof body?.remedy === "string" ? body.remedy : undefined;
    return { kind: "typed_error", status: res.status, code, remedy };
  }
  const body = await readJsonObject(res);
  if (body === null) return { kind: "malformed_success", status: res.status };
  return { kind: "ok", body };
}

/** The confirmed stored row of a successful response. */
export type AgentAdminMutationStored = Record<string, unknown>;

export type AgentAdminMutationVerdict =
  | { readonly ok: true; readonly stored: AgentAdminMutationStored }
  | { readonly ok: false; readonly reason: string };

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
  if (result.op !== command.op) return { ok: false, reason: "the response names a different operation" };

  if (command.op === "recheck") {
    if (typeof result.fence_cleared !== "boolean") return { ok: false, reason: "the response has no fence verdict" };
    const verdict = verifyStored(result.stored, command);
    return verdict;
  }

  if (!writeConfirmed(result, "update_hashes", command.id)) {
    return { ok: false, reason: "the response does not confirm this id's update" };
  }
  const updated = result.update_hashes;
  if (!Array.isArray(updated) || updated.length !== 1 || updated[0] !== command.id) {
    return { ok: false, reason: "the response does not acknowledge exactly this id" };
  }
  const skipped = result.skipped_hashes;
  if (!Array.isArray(skipped) || skipped.length !== 0) {
    return { ok: false, reason: "the response reports skipped rows" };
  }
  return verifyStored(result.stored, command);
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
