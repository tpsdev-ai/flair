/**
 * principal-kind.ts — the Agent kinds a write may supply (flair#2084).
 *
 * Dependency-free, so the server writers (resources/) and the CLI share one
 * rule. A supplied kind is accepted only when it is absent (undefined),
 * "agent" or "human"; every other value is refused with `invalid_agent_kind`
 * and never normalized.
 */

/** The principal kinds that may act. */
export const ACTING_PRINCIPAL_KINDS: readonly string[] = Object.freeze(["human", "agent"]);

/** The error code of a write that supplied an Agent kind other than "agent" or "human". */
export const INVALID_AGENT_KIND = "invalid_agent_kind";

/** True iff `kind` is one of ACTING_PRINCIPAL_KINDS ("agent" or "human"). */
export function isActingPrincipalKind(kind: unknown): kind is "human" | "agent" {
  return typeof kind === "string" && ACTING_PRINCIPAL_KINDS.includes(kind);
}

/** True iff a write may supply `kind`: absent (undefined), "agent" or "human". */
export function isAgentKindInput(kind: unknown): boolean {
  return kind === undefined || isActingPrincipalKind(kind);
}

/**
 * A stable description of a supplied kind that never calls the value's own
 * methods: a string in quotes, `null`, `an array`, `an object`, or the
 * value's type.
 */
export function describeAgentKind(kind: unknown): string {
  if (typeof kind === "string") return `"${kind}"`;
  if (kind === null) return "null";
  if (Array.isArray(kind)) return "an array";
  if (typeof kind === "object") return "an object";
  return `a value of type ${typeof kind}`;
}

/** The message of an `invalid_agent_kind` refusal. */
export function invalidAgentKindMessage(kind: unknown): string {
  return `${INVALID_AGENT_KIND}: the supplied Agent kind ${describeAgentKind(kind)} is not "agent" or "human"; supply one of them or omit kind.`;
}

/**
 * For a client that reads a stored Agent row: the code the principal policy
 * (resources/principal-policy.ts) refuses a row with this stored kind with
 * (`surface_principal_dormant` or `principal_policy_invalid`), or null when
 * the kind may act (absent, "agent" or "human").
 */
export function storedAgentKindRefusal(kind: unknown): "surface_principal_dormant" | "principal_policy_invalid" | null {
  if (isAgentKindInput(kind)) return null;
  return kind === "surface" ? "surface_principal_dormant" : "principal_policy_invalid";
}
