/**
 * flair-agent-role.ts — the `flair_agent` Harper role's grant spec and the
 * provisioning of the `flair-agent` user that carries it, shared by the CLI
 * (`ensureFlairAgentRole` / `ensureFlairAgentUser`, src/cli.ts), the server's
 * start (resources/flair-agent-role-boot.ts) and `flair doctor`. No Harper imports.
 */

// ─── flair_agent role ────────────────────────────────────────────────────────
//
// The auth reshape replaces the global gate's "verified agent borrows admin
// super_user" elevation with a real, least-privilege Harper role. After an
// agent's Ed25519 signature verifies, resources resolve the request to the
// shared `flair_agent`-roled user instead of admin. Critically: with no
// `super_user` and no operations grants, /sql and /graphql become NATIVELY 403
// for agents (the raw-query block the gate hand-rolled is now enforced by
// Harper itself).

// Harper 5.0.21 add_role requires an `attribute_permissions` array on EVERY table
// grant (empty = no attribute-level restriction, so the table-level CRUD applies);
// omitting it makes add_role reject the whole spec ("Missing 'attribute_permissions'
// array"). Validated live against a spawned Harper. This helper guarantees the
// array is never forgotten. Also: `cluster_user` is NOT a valid top-level key —
// Harper reads unrecognized top-level keys as database names ("database
// 'cluster_user' does not exist"); only super_user / structure_user are recognized.
const grant = (read: boolean, insert: boolean, update: boolean, del: boolean) =>
  ({ read, insert, update, delete: del, attribute_permissions: [] });

/** Canonical permission spec for flair_agent (least-privilege; real @table names). */
export const FLAIR_AGENT_PERMISSION = {
  super_user: false,
  structure_user: false,
  flair: {
    tables: {
      // Core agent-owned data — CRUD envelope.
      Memory:          grant(true,  true,  true,  true),
      MemoryCandidate: grant(true,  true,  true,  true),
      MemoryGrant:     grant(true,  true,  true,  true),
      // Asset (images-in-Flair slice 1). Harper authorizes BEFORE Asset.post
      // runs, so a de-elevated flair_agent needs the table grant or signed
      // POST /Asset 403s as AccessViolation (Kern P0). CRUD envelope;
      // owner-only + write-time size/MIME gates live in resources/Asset.ts.
      Asset:           grant(true,  true,  true,  true),
      Soul:            grant(true,  true,  true,  false),
      OrgEvent:        grant(true,  true,  true,  true),
      WorkspaceState:  grant(true,  true,  true,  true),
      Relationship:    grant(true,  true,  true,  true),
      // Flair Relay S1 (flair#1521). Harper authorizes BEFORE the resource
      // methods run, so a de-elevated flair_agent needs the table grant OR it
      // 403s on POST /Message before relaySend is reached (Kern P0-2). read =
      // the party-scoped collection (Message.search); insert = send via post().
      // update = FALSE (least privilege, Kern P0 blocker): the ack's write goes
      // through the IN-PROCESS static accessor (relayConsume → deps.messages.put),
      // which bypasses role gates entirely — the same raw-put seam Federation.ts
      // relies on — so update:true is NOT needed for any legitimate path. Leaving
      // it granted let PATCH /Message/<id> reach Table's update verb, whose
      // authorize step consults update:true and PASSES for any de-elevated agent,
      // bypassing Message.put()'s FORBIDDEN guard AND relayConsume's recipient-only
      // check (Message has no patch() at the platform level → TableResource.patch
      // runs update()+save() directly). delete = false: direct deletes are
      // admin/internal only. Message.patch() also guards the verb in-resource.
      Message:         grant(true,  true,  false, false),
      Integration:     grant(true,  true,  true,  true),
      Credential:      grant(true,  true,  true,  true),
      // Presence: an agent removes its own presence row with an addressed
      // DELETE. Addressing and ownership stay with resources/Presence.ts
      // delete() and the owner-scoped write guard, which refuse a keyless
      // DELETE and a DELETE of another agent's row.
      Presence:        grant(true,  true,  true,  true),
      // MemoryUsage (flair#683): the usage-feedback dedup ledger. Read (own
      // contributions, scoped in resources/MemoryUsage.ts) + insert (a fresh
      // contribution row) only — NO update/delete. This is load-bearing, not
      // just least-privilege tidiness: the dedup rule ("(agent, memory)
      // contributes ≤ 1") is enforced by requiring a NEW ledger row before
      // any usageCount bump; if an agent could delete its own row, it could
      // re-trigger the /RecordUsage endpoint for the same memory indefinitely
      // (create → count → delete → count again → repeat), defeating the cap
      // entirely. See resources/MemoryUsage.ts's module doc.
      MemoryUsage:     grant(true,  true,  false, false),
      // MemoryHitStat (flair#1528): internal search-hit ledger. No agent REST
      // surface (@table without @export). Counts overlay onto Memory reads.
      MemoryHitStat:   grant(false, false, false, false),
      // Agent: read for discovery, update own card; creation/removal is admin.
      Agent:           grant(true,  false, true,  false),
      // Read-only reference data.
      Instance:        grant(true,  false, false, false),
      // flair#2141 S1: org-scope skill assignments. Agents read them; every
      // write is operator/internal only (resources/OrgSkillAssignment.ts), so
      // no write grant. The history table has no direct REST route.
      OrgSkillAssignment:        grant(true,  false, false, false),
      OrgSkillAssignmentHistory: grant(false, false, false, false),
      // flair#2139 S1: instruction-version history. Read only — the resource
      // itself denies every mutation verb to every principal, and the only
      // application writer is the in-process append helper. See resources/InstructionVersion.ts.
      InstructionVersion: grant(true, false, false, false),
      // Federation / OAuth / IdP / internal — system + admin only; agents get none.
      Peer:          grant(false, false, false, false),
      PairingToken:  grant(false, false, false, false),
      SyncLog:       grant(false, false, false, false),
      OAuthClient:   grant(false, false, false, false),
      OAuthToken:    grant(false, false, false, false),
      OAuthAuthCode: grant(false, false, false, false),
      IdpConfig:     grant(false, false, false, false),
      IdJagReplay:   grant(false, false, false, false),
    },
  },
};

export const FLAIR_AGENT_ROLE_NAME = "flair_agent";

/** The Harper user that carries the `flair_agent` role. */
export const FLAIR_AGENT_USERNAME = "flair-agent";

/** One Harper operation: the ops API from the CLI, `server.operation` in-process. */
export type RoleOperation = (body: Record<string, unknown>) => Promise<unknown>;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The status an operation error carries, as a finite number only. A status is
 * never the message or the request that produced it, so an operation that
 * carries a password cannot copy the password into a log line through an error
 * that echoes its request.
 */
function statusOf(err: unknown): number | null {
  const value = (err as { status?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The operation codes kept in a provisioning error's message. */
const KNOWN_OPERATION_CODES: ReadonlySet<string> = Object.freeze(
  new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ECONNABORTED",
    "ETIMEDOUT",
    "EPIPE",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EACCES",
    "EPERM",
    "ENOENT",
  ]),
);

/**
 * A code an operation error carries, kept only when it is one of the known
 * operation codes in KNOWN_OPERATION_CODES. Any other code text is omitted:
 * an error that echoes its request can put a password in `code`.
 */
function codeOf(err: unknown): string | null {
  const value = (err as { code?: unknown })?.code;
  return typeof value === "string" && KNOWN_OPERATION_CODES.has(value) ? value : null;
}

/**
 * An operation error reduced to the operation's name and its status or code.
 * `alreadyExists` is classified from the underlying error (Harper's 409 /
 * "already exists" answer) but is never copied into the message.
 */
export class RoleOperationError extends Error {
  readonly operation: string;
  readonly status: number | null;
  readonly code: string | null;
  readonly alreadyExists: boolean;

  constructor(operation: string, status: number | null, code: string | null, alreadyExists: boolean) {
    const detail = status !== null ? `HTTP ${status}` : code !== null ? code : "";
    super(detail ? `${operation} failed: ${detail}` : `${operation} failed`);
    this.name = "RoleOperationError";
    this.operation = operation;
    this.status = status;
    this.code = code;
    this.alreadyExists = alreadyExists;
  }
}

/** Runs one operation on a copy of `body`; a failure names the operation and its status or code only. */
async function call(op: RoleOperation, body: Record<string, unknown>): Promise<unknown> {
  const operation = String(body.operation);
  try {
    return await op({ ...body });
  } catch (err) {
    const alreadyExists =
      (err as { category?: unknown })?.category === "already-exists" || /already exists/i.test(messageOf(err));
    throw new RoleOperationError(operation, statusOf(err), codeOf(err), alreadyExists);
  }
}

/** Harper's answer to an add_role / add_user whose name another writer holds. */
export function isAlreadyExists(err: unknown): boolean {
  return err instanceof RoleOperationError ? err.alreadyExists : /already exists/i.test(messageOf(err));
}

/** The rows of a `list_roles` answer named `flair_agent`. Throws when the answer is not a list. */
function flairAgentRoleRows(roles: unknown): any[] {
  if (!Array.isArray(roles)) throw new Error("list_roles did not return a list of roles");
  return roles.filter((r: any) => r?.role === FLAIR_AGENT_ROLE_NAME || r?.name === FLAIR_AGENT_ROLE_NAME);
}

/** JSON with every object's keys in sorted order, so key order does not matter. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

function grantsMatch(roleRow: any): boolean {
  const permission = roleRow?.permission ?? roleRow?.role?.permission;
  return canonicalJson(permission) === canonicalJson(FLAIR_AGENT_PERMISSION);
}

/** The `flair_agent` role row, or null. Throws when the list cannot be read or names more than one. */
async function readFlairAgentRole(op: RoleOperation): Promise<any | null> {
  const rows = flairAgentRoleRows(await call(op, { operation: "list_roles" }));
  if (rows.length > 1) throw new Error(`${rows.length} roles are named ${FLAIR_AGENT_ROLE_NAME}`);
  return rows[0] ?? null;
}

/** The `flair-agent` row of a `list_users` answer, or null. Throws when the answer is not a list. */
function flairAgentUserRow(users: unknown): any | null {
  if (!Array.isArray(users)) throw new Error("list_users did not return a list of users");
  return users.find((u: any) => u?.username === FLAIR_AGENT_USERNAME) ?? null;
}

function carriesFlairAgentRole(userRow: any): boolean {
  const role = userRow?.role;
  return role !== null && typeof role === "object" && (role.role === FLAIR_AGENT_ROLE_NAME || role.name === FLAIR_AGENT_ROLE_NAME);
}

/**
 * The permission keys the canonical account carries: this release's grant spec
 * plus the `system` block Harper adds when it resolves a user's role.
 */
const PROVISIONED_PERMISSION_KEYS = new Set(["super_user", "structure_user", "flair", "system"]);

/** A non-null, non-array object. */
function isGrantObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * True when `system` names no grant: its only key is `tables`, every table
 * entry is an object using only `read`, `insert`, `update`, `delete` and
 * `attribute_permissions`, the four flags are false where present, and
 * `attribute_permissions` is absent or empty.
 */
function systemGrantsNothing(system: unknown): boolean {
  if (!isGrantObject(system)) return false;
  const keys = Object.keys(system);
  if (keys.length !== 1 || keys[0] !== "tables") return false;
  if (!isGrantObject(system.tables)) return false;
  for (const grant of Object.values(system.tables)) {
    if (!isGrantObject(grant)) return false;
    for (const [key, value] of Object.entries(grant)) {
      if (key === "attribute_permissions") {
        if (!Array.isArray(value) || value.length !== 0) return false;
      } else if (key === "read" || key === "insert" || key === "update" || key === "delete") {
        if (value !== false) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

/**
 * True when `user` is the account this release provisions: active, named
 * `flair-agent`, carrying a role named `flair_agent`, without `super_user` or
 * `structure_user`, with no grant key beyond the canonical ones (`flair`,
 * `system`, and the two flags), with any `system` block present granting
 * nothing, and with `flair` grants equal to FLAIR_AGENT_PERMISSION's.
 */
export function isProvisionedAgentAccount(user: unknown): boolean {
  if (user === null || typeof user !== "object") return false;
  const account = user as { active?: unknown; username?: unknown; role?: unknown };
  if (account.active !== true) return false;
  if (account.username !== FLAIR_AGENT_USERNAME) return false;
  const role = account.role;
  if (role === null || typeof role !== "object") return false;
  const named = role as { role?: unknown; name?: unknown; permission?: unknown };
  if ((named.role ?? named.name) !== FLAIR_AGENT_ROLE_NAME) return false;
  const permission = named.permission;
  if (permission === null || typeof permission !== "object" || Array.isArray(permission)) return false;
  const perms = permission as Record<string, unknown>;
  if (perms.super_user !== undefined && perms.super_user !== false) return false;
  if (perms.structure_user !== undefined && perms.structure_user !== false) return false;
  if (perms.system !== undefined && !systemGrantsNothing(perms.system)) return false;
  for (const key of Object.keys(perms)) {
    if (!PROVISIONED_PERMISSION_KEYS.has(key)) return false;
  }
  return canonicalJson(perms.flair) === canonicalJson(FLAIR_AGENT_PERMISSION.flair);
}

/** Why a `flair-agent` lookup did not yield the provisioned account. */
export type AgentAccountState = "lookup failed" | "absent" | "inactive" | "other role" | "other grants";

// Harper 5.3.6's inactive-user rejection: USER_INACTIVE in
// utility/errors/commonErrors.ts:116, raised by findAndValidateUser in
// security/user.ts:585 with status 401.
const HARPER_USER_INACTIVE_MESSAGE = "Cannot complete request: User is inactive";

/**
 * The state of the account a refused agent request reports. A lookup that
 * threw is `lookup failed`, except Harper's inactive-user rejection (that
 * exact message), which is `inactive`; a returned user not named `flair-agent`
 * is `lookup failed`; then absent / inactive / other role / other grants.
 */
export function agentAccountState(user: unknown, readError: unknown): AgentAccountState {
  if (readError !== null && readError !== undefined) {
    return isHarperInactiveRejection(readError) ? "inactive" : "lookup failed";
  }
  if (user === null || typeof user !== "object") return "absent";
  const account = user as { active?: unknown; username?: unknown; role?: unknown };
  if (account.username !== FLAIR_AGENT_USERNAME) return "lookup failed";
  const role = account.role;
  if (role === null || typeof role !== "object") return "absent";
  if (account.active !== true) return "inactive";
  const name = (role as { role?: unknown; name?: unknown }).role ?? (role as { name?: unknown }).name;
  return name === FLAIR_AGENT_ROLE_NAME ? "other grants" : "other role";
}

/** Whether `error` is Harper's inactive-user rejection. */
function isHarperInactiveRejection(error: unknown): boolean {
  if (!(error instanceof Error) || error.message !== HARPER_USER_INACTIVE_MESSAGE) return false;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return statusCode === undefined || statusCode === 401;
}

/** The operator action logged for `state`. */
export function agentAccountRemedy(state: AgentAccountState): string {
  switch (state) {
    case "absent":
      return "flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent); fix them, then flair restart creates the account at start";
    case "lookup failed":
      return "the end of this line shows a shortened first line of the thrown message, or the returned username value; a fresh signed request that reaches this check looks the account up again, and flair doctor checks the role and user and reports any problems it finds when it can read the operations API";
    case "inactive":
    case "other role":
    case "other grants":
      return "flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)";
  }
}

/** The `[flair-agent-role]` refusal line for a refused agent request. */
export function agentAccountRefusalLine(user: unknown, readError: unknown): string {
  const state = agentAccountState(user, readError);
  return `an agent request was refused: the flair-agent account is ${state}. Remedy: ${agentAccountRemedy(state)}${lookupResultSuffix(user, readError, state)}`;
}

/** The ` Lookup result: ...` suffix a `lookup failed` line carries. */
function lookupResultSuffix(user: unknown, readError: unknown, state: AgentAccountState): string {
  if (state !== "lookup failed") return "";
  const firstLine = (value: string) => value.split(/\r?\n/)[0].slice(0, 200);
  if (readError !== null && readError !== undefined) return ` Lookup result: ${firstLine(messageOf(readError))}`;
  const username = (user as { username?: unknown } | null)?.username;
  return ` Lookup result: returned user ${firstLine(String(username))}`;
}

/**
 * Brings an existing `flair_agent` role to FLAIR_AGENT_PERMISSION (flair#2141
 * S1): "updated" after an `alter_role`, "unchanged" when it already matches,
 * "absent" when the instance has no such role (this never creates it). Throws
 * when the role list cannot be read or names more than one such role; nothing
 * is written then.
 */
export async function alignFlairAgentRole(op: RoleOperation): Promise<"updated" | "unchanged" | "absent"> {
  const existing = await readFlairAgentRole(op);
  if (!existing) return "absent";
  if (grantsMatch(existing)) return "unchanged";
  // Harper's alter_role addresses the role by its `id`.
  if (typeof existing.id !== "string" || existing.id.length === 0) throw new Error("the flair_agent role has no id");
  await call(op, { operation: "alter_role", id: existing.id, role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
  return "updated";
}

/**
 * Ensures the `flair_agent` role exists with FLAIR_AGENT_PERMISSION: "created"
 * after an `add_role`, else as alignFlairAgentRole. An `add_role` that the
 * operation reports as "already exists" (another worker or node added it after
 * the read) re-reads and aligns. The server start's operation reports it; the
 * CLI's ops API adapter reports only a duplicate user, so there a duplicate
 * role still fails.
 */
export async function ensureFlairAgentRoleWith(op: RoleOperation): Promise<"created" | "updated" | "unchanged"> {
  const aligned = await alignFlairAgentRole(op);
  if (aligned !== "absent") return aligned;
  try {
    await call(op, { operation: "add_role", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    return "created";
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }
  const again = await alignFlairAgentRole(op);
  if (again === "absent") throw new Error(`add_role answered that the ${FLAIR_AGENT_ROLE_NAME} role exists, but list_roles does not list it`);
  return again;
}

/** A random password for a new `flair-agent` user. */
function newFlairAgentPassword(): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

async function repairFlairAgentUser(op: RoleOperation, userRow: any): Promise<"repaired" | "unchanged"> {
  if (carriesFlairAgentRole(userRow) && userRow.active === true) return "unchanged";
  // No password: an existing user's password is left as it is.
  await call(op, { operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
  return "repaired";
}

/**
 * Ensures the `flair-agent` user exists, is active and carries the
 * `flair_agent` role: "created" after an `add_user` with a random password,
 * "repaired" after an `alter_user` (role and active only), "unchanged" when it
 * already holds. An `add_user` answered "already exists" re-reads and repairs.
 * The role must exist first.
 */
export async function ensureFlairAgentUserWith(
  op: RoleOperation,
  newPassword: () => string = newFlairAgentPassword,
): Promise<"created" | "repaired" | "unchanged"> {
  const existing = flairAgentUserRow(await call(op, { operation: "list_users" }));
  if (existing) return repairFlairAgentUser(op, existing);
  try {
    await call(op, { operation: "add_user", username: FLAIR_AGENT_USERNAME, password: newPassword(), role: FLAIR_AGENT_ROLE_NAME, active: true });
    return "created";
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }
  const again = flairAgentUserRow(await call(op, { operation: "list_users" }));
  if (!again) throw new Error(`add_user answered that the ${FLAIR_AGENT_USERNAME} user exists, but list_users does not list it`);
  return repairFlairAgentUser(op, again);
}

/** A state of the agent account that `flair doctor` reports as failing. */
export type FlairAgentAccountProblem =
  | "role-missing"
  | "role-duplicated"
  | "role-grants-differ"
  | "user-missing"
  | "user-role-less"
  | "user-inactive";

const PROBLEM_TEXT: Record<FlairAgentAccountProblem, string> = {
  "role-missing": `the ${FLAIR_AGENT_ROLE_NAME} role does not exist`,
  "role-duplicated": `more than one role is named ${FLAIR_AGENT_ROLE_NAME}`,
  "role-grants-differ": `the ${FLAIR_AGENT_ROLE_NAME} role's grants differ from this release's`,
  "user-missing": `the ${FLAIR_AGENT_USERNAME} user does not exist`,
  "user-role-less": `the ${FLAIR_AGENT_USERNAME} user does not carry the ${FLAIR_AGENT_ROLE_NAME} role`,
  "user-inactive": `the ${FLAIR_AGENT_USERNAME} user is inactive`,
};

export function describeFlairAgentAccountProblems(problems: readonly FlairAgentAccountProblem[]): string {
  return problems.map((p) => PROBLEM_TEXT[p]).join("; ");
}

/** The operator's remedy for `problems`. */
export function flairAgentAccountRemedy(problems: readonly FlairAgentAccountProblem[]): string {
  if (problems.includes("role-duplicated")) {
    return `keep one ${FLAIR_AGENT_ROLE_NAME} role (drop_role the others), then restart Flair (flair restart)`;
  }
  return "restart Flair (flair restart) for another provisioning attempt; if the state remains, read the server log line marked [flair-agent-role]";
}

/**
 * The account's problems, from a `list_roles` and a `list_users` answer; empty
 * when the role and the user are as this release provisions them. Throws when
 * either answer is not a list.
 */
export function flairAgentAccountProblems(roles: unknown, users: unknown): FlairAgentAccountProblem[] {
  const roleRows = flairAgentRoleRows(roles);
  const userRow = flairAgentUserRow(users);
  const problems: FlairAgentAccountProblem[] = [];
  if (roleRows.length === 0) problems.push("role-missing");
  else if (roleRows.length > 1) problems.push("role-duplicated");
  else if (!grantsMatch(roleRows[0])) problems.push("role-grants-differ");
  if (!userRow) {
    problems.push("user-missing");
  } else {
    if (!carriesFlairAgentRole(userRow)) problems.push("user-role-less");
    if (userRow.active !== true) problems.push("user-inactive");
  }
  return problems;
}

/** Reads the account's problems through `op`. Throws when either list cannot be read. */
export async function readFlairAgentAccountProblems(op: RoleOperation): Promise<FlairAgentAccountProblem[]> {
  const roles = await call(op, { operation: "list_roles" });
  const users = await call(op, { operation: "list_users" });
  return flairAgentAccountProblems(roles, users);
}

const WRITE_OPERATIONS = new Set(["add_role", "alter_role", "add_user", "alter_user"]);

/**
 * Ensures the role, then the user, then reads both back; a read-back that still
 * finds a problem runs the two steps once more. Returns the write operations
 * that succeeded, in order (empty when nothing was written). Throws, naming the
 * failed operation or the remaining problems, when the account cannot be
 * brought to the provisioned state.
 */
export async function ensureFlairAgentAccount(
  op: RoleOperation,
  newPassword: () => string = newFlairAgentPassword,
): Promise<{ writes: string[] }> {
  const writes: string[] = [];
  const tracked: RoleOperation = async (body) => {
    const operation = String(body.operation);
    const result = await op(body);
    if (WRITE_OPERATIONS.has(operation)) writes.push(operation);
    return result;
  };
  let problems: FlairAgentAccountProblem[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await ensureFlairAgentRoleWith(tracked);
    await ensureFlairAgentUserWith(tracked, newPassword);
    problems = await readFlairAgentAccountProblems(tracked);
    if (problems.length === 0) return { writes };
  }
  throw new Error(`after provisioning, ${describeFlairAgentAccountProblems(problems)}`);
}
