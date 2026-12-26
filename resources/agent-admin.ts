/**
 * agent-admin.ts — the ONE answer to "is this principal an administrator?".
 *
 * The Agent (Principal) record carries two fields that both read as if they
 * answered that question:
 *
 *   role: String       — administrator when the value is exactly "admin"
 *   admin: Boolean     — "admin principals can manage other principals"
 *
 * They used to be consulted by DIFFERENT consumers, which is the whole defect
 * (flair#941):
 *
 *   - resources/agent-auth.ts's isAdmin() — the single gate behind allowAdmin(),
 *     and therefore behind every admin-only resource — searched `role` and
 *     ignored `admin` completely.
 *   - resources/mcp-handler.ts OR-ed the two together.
 *   - Every reporter (flair principal show/list, the admin dashboard) displayed
 *     `admin`, and every writer except AgentSeed wrote `admin`.
 *
 * So the field the product wrote and displayed was not the field the gate read.
 * `flair principal add --admin` stored `admin: true` and granted nothing, while
 * the dashboard confidently printed "admin: yes" for a principal that
 * allowAdmin() rejects. Both directions are silent, and one of them is silent in
 * the direction that flatters the operator.
 *
 * ─── The rule ────────────────────────────────────────────────────────────────
 *
 * `role === ADMIN_ROLE` is the AUTHORITY. `admin` is a SERVER-MAINTAINED MIRROR
 * of it and is never read to reach an authorization decision again.
 *
 * Every decider and every reporter calls {@link agentRecordIsAdmin}, so no two
 * surfaces can answer this question differently. POST, PUT and an ordinary PATCH
 * that names one of the fields reconcile the two, with {@link reconcileAdminFields} or,
 * for a PATCH by an administrator or a trusted internal call,
 * {@link patchedAdminFields}.
 *
 * ─── Why `role` is the authority and not `admin` ─────────────────────────────
 *
 * `admin: Boolean` is honestly the better-shaped field: typed, indexed,
 * unambiguous, and already the one every creation path and every UI uses.
 * Making it the authority would nonetheless GRANT admin, on the primary HTTP
 * gate, to every record that currently carries `admin: true` with a non-admin
 * `role` — the records `flair principal add --admin` has been producing all
 * along, which have never been admins. That is a widening of live access as a
 * side effect of a consistency fix, decided by data nobody has audited. Keeping
 * `role` as the authority changes no existing principal's rights on the gate:
 * every principal that is an admin today is an admin after this change, and
 * every principal that is not, is not.
 *
 * Switching the authority to `admin` is a reasonable follow-up, but it is a
 * deliberate privilege migration with an audit of existing records — not
 * something to slip in underneath a naming fix.
 *
 * ─── Records that already carry a mismatch ───────────────────────────────────
 *
 * Nothing is rewritten in bulk; no migration runs. What happens to each shape:
 *
 *   role:"admin" + admin:false|absent  — an admin today, an admin after. The
 *     mirror is stale, so the CLI and dashboard used to report "not an admin"
 *     for a principal holding admin rights; they now report the truth. The
 *     stored mirror is repaired by a PUT or an ordinary PATCH that names `role`.
 *
 *   admin:true + role not "admin"  — NOT an admin today on the gate, and not
 *     after. This is what `flair principal add --admin` produced. The CLI and
 *     dashboard used to report "admin: yes"; they now report the truth, which is
 *     how an operator finds out the grant never took. The remedy is to re-issue
 *     the grant (which now writes both fields). The one behaviour that does
 *     change is the native MCP surface, which used to honour this field on its
 *     own — see resources/mcp-handler.ts. That surface is gated behind
 *     FLAIR_MCP_OAUTH and is default-OFF, so no instance running the shipped
 *     defaults is affected.
 *
 * Deliberately dependency-free — pure predicates over a plain record, importing
 * neither `harper` nor any resource, so the auth gate, the resources, the
 * reporters and the tests can all share it without an import cycle.
 */
import { isSurfaceRecord } from "./principal-policy.js";

/** The exact `role` value that denotes a flair administrator. */
export const ADMIN_ROLE = "admin";

/**
 * THE admin predicate. Every authorization decision and every report of a
 * principal's admin status resolves through this one function.
 *
 * Total over every field combination: a record with a contradictory `admin`
 * mirror gets the SAME answer here as it does at the gate, so a contradiction
 * can never produce two different answers on two different surfaces. It is
 * deliberately NOT an OR over the two fields — see the module header.
 *
 * Note this covers Agent RECORDS only. `FLAIR_ADMIN_AGENTS` is a separate,
 * env-configured admin source union-ed in by resources/agent-auth.ts's
 * agentIsAdmin(); it names agent ids and never touches a record.
 */
export function agentRecordIsAdmin(record: unknown): boolean {
  if (isSurfaceRecord(record)) return false;
  return (record as { role?: unknown } | null | undefined)?.role === ADMIN_ROLE;
}

/**
 * The agent ids `FLAIR_ADMIN_AGENTS` names (comma-separated; entries trimmed,
 * empty entries dropped), read from the environment on every call.
 * resources/agent-auth.ts's agentIsAdmin() reads its environment half through
 * this, and the federation merge reads the same set (flair#2665).
 */
export function configuredAdminAgentIds(raw: string | undefined = process.env.FLAIR_ADMIN_AGENTS): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * THE admin decision for an agent: its id is in the configured
 * FLAIR_ADMIN_AGENTS set, or `row` (that agent's stored Agent row) carries the
 * admin role. The configured ids come from the environment, and the row is
 * the caller's. A verifier passes the row it checked the request's key
 * against; a null or absent row leaves only the configured ids.
 *
 * Lives here, beside the two halves it unions, so a dependency-free importer
 * (the public facade) can re-export it without loading `harper`.
 * resources/agent-auth.ts re-exports this same function object.
 */
export function agentIsAdmin(agentId: string, row: unknown): boolean {
  // A surface principal is never an administrator: this precedes the
  // configured ids as well as the stored role.
  if (isSurfaceRecord(row)) return false;
  return configuredAdminAgentIds().has(agentId) || agentRecordIsAdmin(row);
}

/**
 * Make a record about to be written self-consistent, so the two fields can
 * never be STORED disagreeing.
 *
 * Admin is requested by EITHER spelling — `role: "admin"` or `admin: true` —
 * because both have been documented and both are what an operator reaches for.
 * Whichever they used, both fields come out of here agreeing. That is what
 * makes `flair principal add --admin` finally do what it says: it writes the
 * Boolean, and the Boolean now carries the record into the authority field.
 *
 * **Honouring `admin: true` here is not a privilege widening.** Every call site
 * is already admin-gated — Agent.post() is allowCreate()=allowAdmin, Agent's
 * update path refuses a privilege change from a non-admin, and AgentSeed is
 * admin-only and re-checks. A caller that can reach this could have written
 * `role: "admin"` directly; this only means they no longer have to know which
 * of the two fields is the real one.
 *
 * A non-admin `role` is free text (a human label — "researcher", "COO") and is
 * left exactly as supplied; only the admin sentinel is normalised.
 *
 * Mutates `content` in place and returns it, matching the surrounding
 * defaults-stamping style in resources/Agent.ts's post().
 */
export function reconcileAdminFields<T extends Record<string, any>>(content: T): T {
  if (!content || typeof content !== "object") return content;
  // Widened locally: `content` is generic so TypeScript will not accept writes
  // to named properties on it, but the whole point here is to normalise those
  // two properties in place and hand the caller back its own object.
  const record = content as Record<string, any>;
  if (record.role === ADMIN_ROLE || record.admin === true) {
    record.role = ADMIN_ROLE;
    record.admin = true;
  } else {
    record.admin = false;
  }
  return content;
}

/**
 * The two fields that an ordinary PATCH of `stored` by an administrator or a trusted internal call stores when it
 * names one of them: `role` in the body decides, `admin: true` alone means the admin role, otherwise the stored role stands, and
 * `admin` follows. Null when `admin` in the body does not fit that role.
 */
export function patchedAdminFields(stored: Record<string, any> | null, body: Record<string, any>): Record<string, any> | null {
  const role = body.role !== undefined ? body.role : body.admin === true ? ADMIN_ROLE : stored?.role;
  const admin = role === ADMIN_ROLE;
  return body.admin !== undefined && (body.admin === true) !== admin ? null : { role, admin };
}

/**
 * True when a stored record's two fields disagree — i.e. it was written by
 * something other than a flair write path (a raw table write, an ops-API
 * insert, a federation merge) and now claims one thing to a reader of `admin`
 * and the opposite to the gate.
 *
 * Reporting-only. Nothing authorizes on this; it exists so a surface can SAY
 * that a record is inconsistent instead of silently picking a side.
 */
export function adminFieldsDisagree(record: unknown): boolean {
  const r = record as { role?: unknown; admin?: unknown } | null | undefined;
  if (!r || typeof r !== "object") return false;
  return agentRecordIsAdmin(r) !== (r.admin === true);
}
