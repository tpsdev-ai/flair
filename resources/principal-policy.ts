/**
 * principal-policy.ts — the shared principal-policy decision, taken where an
 * entry path calls it (flair#2084).
 *
 * The stored `Agent.kind` classifies a principal. Two kinds may act: `human`
 * and `agent`. A record with no `kind` attribute at all is a legacy record and
 * is classified `agent`, the default `Agent.post` and the admin reporters
 * apply. `surface` is the host-surface kind: a surface principal is dormant,
 * whatever admin fields it carries. A call to this policy refuses it; on a
 * public operation the HTTP gate may instead answer such a principal as an
 * anonymous request (resources/auth-middleware.ts). On an Ed25519-signed
 * request, the HTTP gate's deactivation check (401 `principal_deactivated`)
 * runs before it reads this policy. Any other stored
 * value (an explicit null, a non-string, an unknown string) is a policy error
 * and is refused.
 *
 * A read of the principal's record that FAILS is never an absent record: it is
 * refused with a retryable answer (503 `principal_policy_unavailable` with
 * Retry-After), distinct from the 403 a surface principal gets, and logged on
 * one line. No failure is remembered between requests: the next request reads
 * the record again. An absent record is refused unless the caller passes
 * `missing: "allow"`. An unregistered id carries no stored kind, so it can
 * never carry surface authority.
 *
 * Dependency-free (no `harper`): the caller passes the read it already uses,
 * so the decision is testable without a server.
 */

/** The stored kind of a host-surface principal. */
export const SURFACE_KIND = "surface";

/** The principal kinds that may act: the writers' allowlist (src/lib/principal-kind.ts). */
import { ACTING_PRINCIPAL_KINDS } from "../src/lib/principal-kind.js";
export { ACTING_PRINCIPAL_KINDS };

/** The error code of a refused surface principal. */
export const SURFACE_PRINCIPAL_DORMANT = "surface_principal_dormant";

/** The message of a refused surface principal. */
export const SURFACE_PRINCIPAL_DORMANT_MESSAGE = "surface principals are dormant; use a human or agent principal.";

/** The JSON body of a refused surface principal on REST. */
export const SURFACE_PRINCIPAL_DORMANT_BODY = JSON.stringify({
  error: SURFACE_PRINCIPAL_DORMANT,
  message: SURFACE_PRINCIPAL_DORMANT_MESSAGE,
});

/** The error code of a principal whose stored kind is not one the policy recognises. */
export const PRINCIPAL_POLICY_INVALID = "principal_policy_invalid";

/** The message of a principal whose stored kind is not one the policy recognises. */
export const PRINCIPAL_POLICY_INVALID_MESSAGE =
  "the principal's stored kind is not a recognised principal kind, so the request was refused; an operator must correct the principal record.";

/** The error code of a principal record the policy could not read. */
export const PRINCIPAL_POLICY_UNAVAILABLE = "principal_policy_unavailable";

/** The message of a principal record the policy could not read: what happened and the operator's remedy. */
export const PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE =
  "the principal record could not be read, so the request was refused; retry. If this persists, an operator should check that the flair Agent table is readable and look for 'principal policy refused' lines with reason=lookup-failed in the flair server log.";

/** The Retry-After value, in seconds, of a refusal whose principal record could not be read. */
export const PRINCIPAL_POLICY_RETRY_AFTER_SECONDS = 5;

/**
 * Test-only fault injection (off unless FLAIR_ENABLE_TEST_FAULT_INJECTION is
 * "1"): FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL lists `<layer>:<principal id>`
 * entries, comma-separated; the policy's own read for a listed pair throws.
 * It can only make a read fail, so it can only refuse.
 */
export const TEST_PRINCIPAL_POLICY_READ_FAIL_ENV = "FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL";

export function testPolicyReadFault(layer: string, principalId: string): boolean {
  if (process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION !== "1") return false;
  const listed = process.env[TEST_PRINCIPAL_POLICY_READ_FAIL_ENV];
  if (!listed) return false;
  return listed.split(",").includes(`${layer}:${principalId}`);
}

/** The error code of an authentication path that requires a stored principal and found none. */
export const PRINCIPAL_MISSING = "principal_missing";

/** The message of an authentication path that requires a stored principal and found none. */
export const PRINCIPAL_MISSING_MESSAGE = "the principal has no stored record, so the request was refused";

/** The error code of a request that presented a credential no principal could be resolved from. */
export const PRINCIPAL_UNRESOLVED = "principal_unresolved";

/** The message of a request that presented a credential no principal could be resolved from. */
export const PRINCIPAL_UNRESOLVED_MESSAGE = "the request presented a credential that resolved to no principal, so it was refused";

export type PrincipalClass =
  | { allowed: true; kind: "human" | "agent"; defaulted: boolean }
  | { allowed: false; reason: "surface" | "malformed" | "missing" };

/**
 * Classify one stored Agent record (or its absence). Pure: no read.
 *
 *   - null/undefined: missing;
 *   - not an object, or an array: malformed;
 *   - any other object whose `kind` is absent (no such property, or undefined): a legacy record, `agent`;
 *   - `kind` "human" or "agent": that kind;
 *   - `kind` "surface": surface, whatever else the record holds;
 *   - anything else (null, a non-string, another string): malformed.
 */
export function classifyPrincipalRecord(record: unknown): PrincipalClass {
  if (record === null || record === undefined) return { allowed: false, reason: "missing" };
  if (typeof record !== "object" || Array.isArray(record)) return { allowed: false, reason: "malformed" };
  const kind = (record as { kind?: unknown }).kind;
  if (kind === undefined) return { allowed: true, kind: "agent", defaulted: true };
  if (kind === SURFACE_KIND) return { allowed: false, reason: "surface" };
  if (typeof kind === "string" && ACTING_PRINCIPAL_KINDS.includes(kind)) {
    return { allowed: true, kind: kind as "human" | "agent", defaulted: false };
  }
  return { allowed: false, reason: "malformed" };
}

/** True iff this stored record is a surface principal. */
export function isSurfaceRecord(record: unknown): boolean {
  return record !== null && typeof record === "object" && (record as { kind?: unknown }).kind === SURFACE_KIND;
}

/** A refusal the policy took: an Error carrying its code and HTTP status. */
export type PrincipalPolicyRefusal = Error & {
  code: string;
  statusCode: number;
  principalPolicy: "surface" | "malformed" | "missing" | "lookup-failed" | "unresolved";
};

/**
 * The refusal for one outcome. Its `name` stays "Error", so its string form is
 * "Error: <message>".
 */
export function principalPolicyRefusal(reason: PrincipalPolicyRefusal["principalPolicy"]): PrincipalPolicyRefusal {
  const [code, statusCode, message] =
    reason === "surface" ? [SURFACE_PRINCIPAL_DORMANT, 403, SURFACE_PRINCIPAL_DORMANT_MESSAGE]
    : reason === "malformed" ? [PRINCIPAL_POLICY_INVALID, 403, PRINCIPAL_POLICY_INVALID_MESSAGE]
    : reason === "missing" ? [PRINCIPAL_MISSING, 403, PRINCIPAL_MISSING_MESSAGE]
    : reason === "unresolved" ? [PRINCIPAL_UNRESOLVED, 403, PRINCIPAL_UNRESOLVED_MESSAGE]
    : [PRINCIPAL_POLICY_UNAVAILABLE, 503, PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE];
  return Object.assign(new Error(message), { code, statusCode, principalPolicy: reason });
}

/** True iff `err` is an Error whose `principalPolicy` and `code` are strings, the shape of this module's refusals. */
export function isPrincipalPolicyRefusal(err: unknown): err is PrincipalPolicyRefusal {
  return err instanceof Error && typeof (err as any).principalPolicy === "string" && typeof (err as any).code === "string";
}

export type PrincipalPolicyDecision =
  | { ok: true; record: unknown; kind: "human" | "agent" | null }
  | { ok: false; refusal: PrincipalPolicyRefusal };

export interface PrincipalPolicyOptions {
  /** The caller's choice for an absent record: "allow" admits it with no kind, "deny" refuses it. */
  missing: "deny" | "allow";
  /** The record the caller has already read (key or signature checked against it); when absent the policy reads it. */
  record?: unknown;
  /** Names the entry path in the server log line of a refusal. */
  layer: string;
}

/**
 * THE policy decision for a principal id. Reads the principal's record through
 * `read` unless `opts.record` carries the row the caller already read; a read
 * that throws is refused (`principal_policy_unavailable`, 503), never taken as absence.
 * A refusal is logged once, naming the entry path, the principal and the
 * reason, so a test can tell which layer refused.
 */
export async function requirePrincipalPolicy(
  principalId: string,
  read: (id: string) => Promise<unknown>,
  opts: PrincipalPolicyOptions,
): Promise<PrincipalPolicyDecision> {
  let record: unknown;
  if (Object.prototype.hasOwnProperty.call(opts, "record")) {
    record = opts.record;
  } else {
    try {
      if (testPolicyReadFault(opts.layer, principalId)) throw new Error("test-only fault: the principal policy read failed");
      record = await read(principalId);
    } catch (error) {
      return refuse(principalId, opts.layer, "lookup-failed", error);
    }
  }
  const cls = classifyPrincipalRecord(record);
  if (cls.allowed) return { ok: true, record, kind: cls.kind };
  if (cls.reason === "missing" && opts.missing === "allow") return { ok: true, record: null, kind: null };
  return refuse(principalId, opts.layer, cls.reason);
}

/** Log and return a refusal the caller decided itself (the same log line as a policy refusal; `error` is a failed read's error). */
export function refusePrincipal(principalId: string, layer: string, reason: PrincipalPolicyRefusal["principalPolicy"], error?: unknown): PrincipalPolicyRefusal {
  return (refuse(principalId, layer, reason, error) as { ok: false; refusal: PrincipalPolicyRefusal }).refusal;
}

function refuse(principalId: string, layer: string, reason: PrincipalPolicyRefusal["principalPolicy"], error?: unknown): PrincipalPolicyDecision {
  const refusal = principalPolicyRefusal(reason);
  console.error(principalPolicyLogLine(principalId, layer, reason, error));
  return { ok: false, refusal };
}

/**
 * The one server log line of a refusal: the entry path, the principal and the
 * reason; for a failed read also `retryable=503` and the first line of the
 * read's error (at most 200 characters).
 */
export function principalPolicyLogLine(principalId: string, layer: string, reason: PrincipalPolicyRefusal["principalPolicy"], error?: unknown): string {
  const line = `[flair] principal policy refused: layer=${layer} principal=${JSON.stringify(principalId)} reason=${reason}`;
  if (reason !== "lookup-failed") return line;
  let detail = "";
  try {
    detail = String((error as { message?: unknown } | null | undefined)?.message ?? error ?? "").split("\n")[0].slice(0, 200);
  } catch {
    detail = "(unreadable error)";
  }
  return `${line} retryable=503 error=${JSON.stringify(detail)}`;
}

/** True iff `refusal` is the retryable answer to a policy read that failed. */
export function isRetryablePolicyRefusal(refusal: PrincipalPolicyRefusal): boolean {
  return refusal.principalPolicy === "lookup-failed";
}

/**
 * Best effort, for a retryable refusal: put Retry-After on the context's
 * response headers (`responseHeaders`, which Harper answers a thrown error
 * with) when it has them, then record the refusal on the request for
 * answerPolicyUnavailable below. A header setter that throws ends both steps.
 */
export function noteRetryAfter(context: unknown, refusal: PrincipalPolicyRefusal): void {
  if (!isRetryablePolicyRefusal(refusal)) return;
  try {
    const c = context as { responseHeaders?: { set?: (k: string, v: string) => void }; request?: { responseHeaders?: { set?: (k: string, v: string) => void } } } | null | undefined;
    const headers = c?.responseHeaders ?? c?.request?.responseHeaders;
    headers?.set?.("Retry-After", String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS));
    // Recorded on the request too, for answerPolicyUnavailable below.
    const request = (c?.request ?? c) as Record<string, unknown> | null | undefined;
    if (request && typeof request === "object") request[POLICY_UNAVAILABLE_MARK] = refusal;
  } catch {
    // A context whose headers cannot be set keeps the refusal's status and body.
  }
}

const POLICY_UNAVAILABLE_MARK = "_flairPolicyUnavailable";

/**
 * The HTTP answer to a request after the resource layer has answered it. A
 * failed policy read thrown inside a resource's allow* hook reaches the client
 * as Harper's generic denial (Harper answers any allow* throw with 401 or
 * 403). When a policy read for this request failed (noteRetryAfter recorded
 * it) and the answer is such a denial, the retryable refusal is answered
 * instead. Every other answer is returned unchanged, so this can only turn a
 * denial into another refusal.
 */
export function answerPolicyUnavailable<T>(request: unknown, response: T): T | Response {
  const refusal = (request as Record<string, unknown> | null | undefined)?.[POLICY_UNAVAILABLE_MARK] as PrincipalPolicyRefusal | undefined;
  const status = (response as { status?: unknown } | null | undefined)?.status;
  if (!refusal || (status !== 401 && status !== 403)) return response;
  return principalPolicyResponse(refusal);
}

/**
 * A resource handler's decision that reads the principal record itself
 * (resources/agent-auth.ts annotatedCallerIsAdmin): the decision, or, when it
 * throws an error isPrincipalPolicyRefusal matches, that error's REST answer
 * (principalPolicyResponse) for the handler to return before doing anything
 * else. Any other error is rethrown.
 */
export async function policyDecisionOrAnswer<T>(decision: Promise<T>): Promise<T | Response> {
  try {
    return await decision;
  } catch (err) {
    if (isPrincipalPolicyRefusal(err)) return principalPolicyResponse(err);
    throw err;
  }
}

/** The REST answer for a refusal: its HTTP status and the JSON `{error, message}` body; Retry-After on a failed read. */
export function principalPolicyResponse(refusal: PrincipalPolicyRefusal): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (isRetryablePolicyRefusal(refusal)) headers["retry-after"] = String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS);
  return new Response(JSON.stringify({ error: refusal.code, message: refusal.message }), {
    status: refusal.statusCode,
    headers,
  });
}
