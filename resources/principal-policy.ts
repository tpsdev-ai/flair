/**
 * principal-policy.ts — the one principal-policy decision every
 * authentication path takes before it lets a principal act (flair#2084).
 *
 * The stored `Agent.kind` classifies a principal. Two kinds may act: `human`
 * and `agent`. A record with no `kind` attribute at all is a legacy record and
 * is classified `agent`, the default `Agent.post` and the admin reporters
 * apply. `surface` is the host-surface kind: a surface principal is dormant
 * and is refused on every path, whatever its `status` and whatever admin
 * fields it carries. Any other stored value (an explicit null, a non-string,
 * an unknown string) is a policy error and is refused.
 *
 * A read of the principal's record that FAILS is never an absent record: it is
 * refused. An absent record is refused unless the caller names a deliberate
 * exception (`missing: "allow"`): operator/bootstrap credentials Harper
 * itself authenticated, and an in-process assertion of an unregistered id
 * (resources/in-process.ts). An unregistered id carries no stored kind, so it
 * can never carry surface authority.
 *
 * Dependency-free (no `harper`): the caller passes the read it already uses,
 * so the decision is testable without a server and shared by the HTTP gate,
 * the resource resolver, Presence and native MCP.
 */

/** The stored kind of a host-surface principal. */
export const SURFACE_KIND = "surface";

/** The principal kinds that may act. */
export const ACTING_PRINCIPAL_KINDS: readonly string[] = Object.freeze(["human", "agent"]);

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

/** The error code of a principal record that could not be read (the code resources/agent-auth.ts already names). */
export const PRINCIPAL_LOOKUP_FAILED = "agent_lookup_failed";

/** The message of a principal record that could not be read. */
export const PRINCIPAL_LOOKUP_FAILED_MESSAGE = "the principal record could not be read, so the request was refused";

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
 *   - not a plain object: malformed;
 *   - `kind` absent (no such property, or undefined): a legacy record, `agent`;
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
 * "Error: <message>", the form Harper's stream adapters send.
 */
export function principalPolicyRefusal(reason: PrincipalPolicyRefusal["principalPolicy"]): PrincipalPolicyRefusal {
  const [code, statusCode, message] =
    reason === "surface" ? [SURFACE_PRINCIPAL_DORMANT, 403, SURFACE_PRINCIPAL_DORMANT_MESSAGE]
    : reason === "malformed" ? [PRINCIPAL_POLICY_INVALID, 403, PRINCIPAL_POLICY_INVALID_MESSAGE]
    : reason === "missing" ? [PRINCIPAL_MISSING, 403, PRINCIPAL_MISSING_MESSAGE]
    : reason === "unresolved" ? [PRINCIPAL_UNRESOLVED, 403, PRINCIPAL_UNRESOLVED_MESSAGE]
    : [PRINCIPAL_LOOKUP_FAILED, 500, PRINCIPAL_LOOKUP_FAILED_MESSAGE];
  return Object.assign(new Error(message), { code, statusCode, principalPolicy: reason });
}

/** True iff `err` is a refusal this module produced. */
export function isPrincipalPolicyRefusal(err: unknown): err is PrincipalPolicyRefusal {
  return err instanceof Error && typeof (err as any).principalPolicy === "string" && typeof (err as any).code === "string";
}

export type PrincipalPolicyDecision =
  | { ok: true; record: unknown; kind: "human" | "agent" | null }
  | { ok: false; refusal: PrincipalPolicyRefusal };

export interface PrincipalPolicyOptions {
  /** "allow" only for a deliberate exception: an operator/bootstrap credential, or an unregistered in-process assertion. */
  missing: "deny" | "allow";
  /** The record the caller has already read (key or signature checked against it); when absent the policy reads it. */
  record?: unknown;
  /** Names the entry path in the server log line of a refusal. */
  layer: string;
}

/**
 * THE policy decision for a principal id. Reads the principal's record through
 * `read` unless `opts.record` carries the row the caller already read; a read
 * that throws is refused (`agent_lookup_failed`), never taken as absence.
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

/** Log and return a refusal the caller decided itself (the same log line as a policy refusal). */
export function refusePrincipal(principalId: string, layer: string, reason: PrincipalPolicyRefusal["principalPolicy"]): PrincipalPolicyRefusal {
  return (refuse(principalId, layer, reason) as { ok: false; refusal: PrincipalPolicyRefusal }).refusal;
}

function refuse(principalId: string, layer: string, reason: PrincipalPolicyRefusal["principalPolicy"], error?: unknown): PrincipalPolicyDecision {
  const refusal = principalPolicyRefusal(reason);
  console.error(`[flair] principal policy refused: layer=${layer} principal=${JSON.stringify(principalId)} reason=${reason}`, ...(error === undefined ? [] : [{ error }]));
  return { ok: false, refusal };
}

/** The REST answer for a refusal: its HTTP status and the JSON `{error, message}` body. */
export function principalPolicyResponse(refusal: PrincipalPolicyRefusal): Response {
  return new Response(JSON.stringify({ error: refusal.code, message: refusal.message }), {
    status: refusal.statusCode,
    headers: { "content-type": "application/json" },
  });
}
