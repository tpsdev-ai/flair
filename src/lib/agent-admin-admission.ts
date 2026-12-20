/**
 * agent-admin-admission.ts — the administrator verdict for a public
 * administrator command resource (flair#3489 slice 2a), split out so the
 * mapping is pinned without importing Harper.
 *
 * `admitPrincipalWrite` (resources/agent-status-guard.ts) is the ONE classifier
 * the Agent resource's PUT/PATCH already use. This command admits ONLY its
 * `admin` verdict: a trusted internal call is refused on a public route, a
 * verified non-administrator gets 403, and an anonymous verdict — or a `deny`
 * whose caller kind is undefined — gets 401.
 *
 * Dependency-free: the credential-evidence check and the policy refusals stay
 * in the resource, because both need the request and the auth resolver.
 */

/** The action to take for a caller's write-admission verdict. */
export type AdminCommandAdmission =
  | { readonly kind: "admit" }
  | { readonly kind: "refuse"; readonly status: 401 | 403; readonly code: "authentication required" | "forbidden" };

/**
 * Map `admitPrincipalWrite`'s verdict to the command's answer. Only `admin`
 * admits; `deny` with an `anonymous` or undefined `kind` is 401, every other
 * refusal is 403 (a verified non-admin, and the trusted `internal` verdict).
 */
export function adminCommandAdmission(
  verdict: "internal" | "admin" | "non-admin" | "deny",
  kind?: unknown,
): AdminCommandAdmission {
  if (verdict === "admin") return { kind: "admit" };
  if (verdict === "deny" && (kind === "anonymous" || kind === undefined)) {
    return { kind: "refuse", status: 401, code: "authentication required" };
  }
  return { kind: "refuse", status: 403, code: "forbidden" };
}
