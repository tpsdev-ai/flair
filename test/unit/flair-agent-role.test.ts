import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";
import { ensureFlairAgentRole } from "../../src/cli";
import {
  FLAIR_AGENT_PERMISSION,
  agentAccountRefusalLine,
  alignFlairAgentRole,
  describeFlairAgentAccountProblems,
  ensureFlairAgentAccount,
  flairAgentAccountProblems,
  flairAgentAccountRemedy,
  isProvisionedAgentAccount,
  readFlairAgentAccountProblems,
} from "../../src/lib/flair-agent-role";

// Mirrors the federation-pair-role.test.ts pattern: a sequenced global-fetch mock
// that captures the ops-API bodies ensureFlairAgentRole sends.

const OPS_URL = "http://localhost:9925";
const ADMIN = "admin";
const PASS = "secret";
const ROLE_NAME = "flair_agent";

let capturedBodies: Array<Record<string, any>> = [];
const origFetch = globalThis.fetch;

beforeEach(() => { capturedBodies = []; });
afterEach(() => { globalThis.fetch = origFetch; });

function installFetch(responses: Array<{ ok: boolean; body: unknown }>) {
  capturedBodies = []; // each install starts a fresh capture window
  let idx = 0;
  globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : {};
    capturedBodies.push(body);
    const resp = responses[idx++];
    if (!resp) throw new Error(`Unexpected fetch call #${idx}`);
    return {
      ok: resp.ok,
      status: resp.ok ? 200 : 500,
      json: async () => resp.body,
      text: async () => JSON.stringify(resp.body),
    } as unknown as Response;
  }) as any;
}

describe("ensureFlairAgentRole — idempotency", () => {
  it("calls add_role when flair_agent does not exist", async () => {
    installFetch([
      { ok: true, body: [] },          // list_roles → empty
      { ok: true, body: { ok: true } }, // add_role
    ]);
    await ensureFlairAgentRole(OPS_URL, ADMIN, PASS);
    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0].operation).toBe("list_roles");
    expect(capturedBodies[1].operation).toBe("add_role");
    expect(capturedBodies[1].role).toBe(ROLE_NAME);
  });

  it("is a no-op when the role already matches the canonical spec", async () => {
    // First call to capture the canonical permission the impl sends...
    installFetch([{ ok: true, body: [] }, { ok: true, body: { ok: true } }]);
    await ensureFlairAgentRole(OPS_URL, ADMIN, PASS);
    const canonical = capturedBodies[1].permission;

    // ...then prove an existing role with that exact spec is left untouched.
    installFetch([{ ok: true, body: [{ role: ROLE_NAME, permission: canonical }] }]);
    await ensureFlairAgentRole(OPS_URL, ADMIN, PASS);
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0].operation).toBe("list_roles");
  });

  it("calls alter_role when an existing role has different permissions", async () => {
    installFetch([
      { ok: true, body: [{ role: ROLE_NAME, id: "role-row-id-2154", permission: { super_user: true } }] },
      { ok: true, body: { ok: true } },
    ]);
    await ensureFlairAgentRole(OPS_URL, ADMIN, PASS);
    expect(capturedBodies[1].operation).toBe("alter_role");
    expect(capturedBodies[1].role).toBe(ROLE_NAME);
    expect(capturedBodies[1].id).toBe("role-row-id-2154");
  });

  it("refuses to alter a role whose list_roles row carries no id", async () => {
    installFetch([
      { ok: true, body: [{ role: ROLE_NAME, permission: { super_user: true } }] },
    ]);
    await expect(ensureFlairAgentRole(OPS_URL, ADMIN, PASS)).rejects.toThrow("no id");
    // Refused before any write: no alter_role was attempted.
    expect(capturedBodies.map((b) => b.operation)).toEqual(["list_roles"]);
  });
});

describe("ensureFlairAgentRole — security invariants of the grant spec", () => {
  async function captureSpec(): Promise<any> {
    installFetch([{ ok: true, body: [] }, { ok: true, body: { ok: true } }]);
    await ensureFlairAgentRole(OPS_URL, ADMIN, PASS);
    return capturedBodies[1].permission;
  }

  it("never grants super_user/structure_user, and omits cluster_user (Harper misreads it as a db)", async () => {
    const perm = await captureSpec();
    expect(perm.super_user).toBe(false);
    expect(perm.structure_user).toBe(false);
    // cluster_user must NOT be present — Harper reads unknown top-level keys as
    // database names and rejects add_role ("database 'cluster_user' does not exist").
    expect(perm.cluster_user).toBeUndefined();
  });

  it("every table grant carries an attribute_permissions array (add_role requires it)", async () => {
    const tables = (await captureSpec()).flair.tables;
    for (const [name, t] of Object.entries<any>(tables)) {
      expect(Array.isArray(t.attribute_permissions), `${name} missing attribute_permissions array`).toBe(true);
    }
  });

  it("carries no operations grant → /sql and /graphql stay natively 403 for agents", async () => {
    const perm = await captureSpec();
    // No top-level operation/operations permission of any kind.
    expect(perm.operation).toBeUndefined();
    expect(perm.operations).toBeUndefined();
  });

  it("keys grants on real @table names, not the pair-initiator shorthand", async () => {
    const perm = await captureSpec();
    const tables = perm.flair.tables;
    // Real names present...
    for (const t of ["Memory", "Asset", "OrgEvent", "WorkspaceState", "OAuthClient", "Soul"]) {
      expect(tables[t]).toBeDefined();
    }
    // ...and the misleading shorthand the all-false pair role used is absent.
    for (const t of ["Event", "Workspace", "OAuth"]) {
      expect(tables[t]).toBeUndefined();
    }
  });

  it("lets agents CRUD their own core data but locks federation/oauth/idp internals", async () => {
    const tables = (await captureSpec()).flair.tables;
    // Agent-owned data: writable (row-ownership is enforced in allow*, not here).
    expect(tables.Memory).toEqual({ read: true, insert: true, update: true, delete: true, attribute_permissions: [] });
    expect(tables.Asset).toEqual({ read: true, insert: true, update: true, delete: true, attribute_permissions: [] });
    expect(tables.OrgEvent.insert).toBe(true);
    expect(tables.WorkspaceState.update).toBe(true);
    // An agent deletes its own presence row; Presence.delete() scopes it.
    expect(tables.Presence).toEqual({ read: true, insert: true, update: true, delete: true, attribute_permissions: [] });
    // System/admin-only tables: no access at all.
    for (const t of ["Peer", "PairingToken", "SyncLog", "OAuthClient", "OAuthToken", "IdpConfig", "IdJagReplay", "MemoryHitStat"]) {
      expect(tables[t]).toEqual({ read: false, insert: false, update: false, delete: false, attribute_permissions: [] });
    }
  });
});

describe("flair_agent grants for the org skill tables (flair#2141 S1)", () => {
  it("OrgSkillAssignment is read-only for agents; its history table gets nothing", () => {
    const tables = FLAIR_AGENT_PERMISSION.flair.tables;
    expect(tables.OrgSkillAssignment).toEqual({ read: true, insert: false, update: false, delete: false, attribute_permissions: [] });
    expect(tables.OrgSkillAssignmentHistory).toEqual({ read: false, insert: false, update: false, delete: false, attribute_permissions: [] });
  });
});

describe("alignFlairAgentRole — the server's startup check (flair#2141 S1)", () => {
  function fakeOps(listResult: unknown | (() => never)) {
    const calls: Array<Record<string, unknown>> = [];
    const op = async (body: Record<string, unknown>) => {
      calls.push(body);
      if (body.operation === "list_roles") {
        if (typeof listResult === "function") return (listResult as () => never)();
        return listResult;
      }
      return { message: "ok" };
    };
    return { op, calls };
  }

  it("alters an existing role whose grants differ, by its id, to the canonical spec", async () => {
    const { op, calls } = fakeOps([{ id: "role-id-1", role: ROLE_NAME, permission: { super_user: false, flair: { tables: {} } } }]);
    expect(await alignFlairAgentRole(op)).toBe("updated");
    expect(calls.map((c) => c.operation)).toEqual(["list_roles", "alter_role"]);
    expect(calls[1].id).toBe("role-id-1");
    expect(calls[1].permission).toEqual(FLAIR_AGENT_PERMISSION);
  });

  it("a differing role with no id throws, and nothing is written", async () => {
    const { op, calls } = fakeOps([{ role: ROLE_NAME, permission: {} }]);
    await expect(alignFlairAgentRole(op)).rejects.toThrow("no id");
    expect(calls.map((c) => c.operation)).toEqual(["list_roles"]);
  });

  it("leaves a role that already matches untouched", async () => {
    const { op, calls } = fakeOps([{ role: ROLE_NAME, permission: JSON.parse(JSON.stringify(FLAIR_AGENT_PERMISSION)) }]);
    expect(await alignFlairAgentRole(op)).toBe("unchanged");
    expect(calls.map((c) => c.operation)).toEqual(["list_roles"]);
  });

  it("never creates the role on an instance without it", async () => {
    const { op, calls } = fakeOps([{ role: "super_user", permission: { super_user: true } }]);
    expect(await alignFlairAgentRole(op)).toBe("absent");
    expect(calls.map((c) => c.operation)).toEqual(["list_roles"]);
  });

  it("a role list that fails or is not a list throws, and nothing is written", async () => {
    for (const listResult of [() => { throw new Error("list_roles failed"); }, { error: "not a list" }]) {
      const { op, calls } = fakeOps(listResult);
      await expect(alignFlairAgentRole(op)).rejects.toThrow();
      expect(calls.map((c) => c.operation)).toEqual(["list_roles"]);
    }
  });
});

// ─── The agent account: role + user (ensureFlairAgentAccount) ────────────────
//
// A fake of the six Harper operations the provisioning uses. add_role and
// add_user yield a turn after their existence check and before the write, as
// Harper's do, so two parallel callers can interleave between the read and the
// write; alter_role and alter_user write without yielding.
type FakeRole = { id: string; role: string; permission: unknown };
type FakeUser = { username: string; password: string; role: string; active: boolean };

function fakeHarper(seed: { roles?: FakeRole[]; users?: FakeUser[] } = {}) {
  const roles: FakeRole[] = (seed.roles ?? []).map((r) => ({ ...r }));
  const users: FakeUser[] = (seed.users ?? []).map((u) => ({ ...u }));
  const calls: Array<Record<string, any>> = [];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const roleNamed = (name: unknown) => roles.filter((r) => r.role === name);
  const op = async (body: Record<string, any>): Promise<unknown> => {
    calls.push(body);
    switch (body.operation) {
      case "list_roles":
        return JSON.parse(JSON.stringify(roles));
      case "list_users":
        return users.map((u) => ({ username: u.username, active: u.active, role: JSON.parse(JSON.stringify(roles.find((r) => r.id === u.role) ?? null)) ?? undefined }));
      case "add_role": {
        const exists = roleNamed(body.role).length > 0;
        await tick();
        if (exists) throw new Error(`A role with name '${body.role}' already exists`);
        const id = body.id ?? body.role;
        if (!roles.some((r) => r.id === id)) roles.push({ id, role: body.role, permission: JSON.parse(JSON.stringify(body.permission)) });
        return { role: body.role };
      }
      case "alter_role": {
        const row = roles.find((r) => r.id === body.id);
        if (!row) throw new Error("Invalid role id");
        row.permission = JSON.parse(JSON.stringify(body.permission));
        return { id: body.id };
      }
      case "add_user": {
        const found = roleNamed(body.role);
        if (found.length !== 1) throw new Error(found.length === 0 ? `${body.role} role not found` : `Multiple ${body.role} roles found`);
        const exists = users.some((u) => u.username === body.username);
        await tick();
        if (exists || users.some((u) => u.username === body.username)) throw new Error(`User ${body.username} already exists`);
        users.push({ username: body.username, password: body.password, role: found[0].id, active: body.active });
        return `${body.username} successfully added`;
      }
      case "alter_user": {
        const user = users.find((u) => u.username === body.username);
        if (!user) throw new Error("user not found");
        if (body.role !== undefined) {
          const found = roleNamed(body.role);
          if (found.length !== 1) throw new Error(`Update failed.  Requested '${body.role}' role not found.`);
          user.role = found[0].id;
        }
        if (body.active !== undefined) user.active = body.active;
        if (body.password !== undefined) user.password = body.password;
        return { message: "updated 1 of 1 records" };
      }
      default:
        throw new Error(`unexpected operation ${body.operation}`);
    }
  };
  return { op, calls, roles, users };
}

const AGENT_USER = "flair-agent";
const canonicalRole = (): FakeRole => ({ id: ROLE_NAME, role: ROLE_NAME, permission: JSON.parse(JSON.stringify(FLAIR_AGENT_PERMISSION)) });
const agentUser = (over: Partial<FakeUser> = {}): FakeUser => ({ username: AGENT_USER, password: "existing-password", role: ROLE_NAME, active: true, ...over });
const writesIn = (calls: Array<Record<string, any>>) => calls.map((c) => c.operation).filter((o) => !String(o).startsWith("list_"));

describe("ensureFlairAgentAccount — provisions the role and the user", () => {
  it("an instance with neither gets the role with the exact grants and an active user carrying it", async () => {
    const h = fakeHarper();
    const { writes } = await ensureFlairAgentAccount(h.op);
    expect(writes).toEqual(["add_role", "add_user"]);
    expect(h.roles).toEqual([canonicalRole()]);
    expect(h.users).toHaveLength(1);
    expect(h.users[0]).toMatchObject({ username: AGENT_USER, role: ROLE_NAME, active: true });
    expect(h.users[0].password.length).toBeGreaterThanOrEqual(32);
    expect(flairAgentAccountProblems(await h.op({ operation: "list_roles" }), await h.op({ operation: "list_users" }))).toEqual([]);
  });

  it("two fresh instances get two different generated passwords", async () => {
    const first = fakeHarper();
    const second = fakeHarper();
    await ensureFlairAgentAccount(first.op);
    await ensureFlairAgentAccount(second.op);
    expect(first.users[0].password.length).toBeGreaterThanOrEqual(32);
    expect(second.users[0].password.length).toBeGreaterThanOrEqual(32);
    expect(first.users[0].password).not.toBe(second.users[0].password);
  });

  it("a failed add_user throws an error naming the operation, without the generated password", async () => {
    const h = fakeHarper();
    let sent = "";
    const op = async (body: Record<string, any>) => {
      if (body.operation === "add_user") {
        sent = body.password;
        // An operation error that echoes its FULL request, password included.
        throw new Error(JSON.stringify(body));
      }
      return h.op(body);
    };
    const err = await ensureFlairAgentAccount(op).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(sent.length).toBeGreaterThanOrEqual(32);
    expect((err as Error).message).toContain("add_user failed");
    expect((err as Error).message).not.toContain(sent);
    expect((err as Error).message).not.toContain('password":');
    expect(String((err as Error).stack ?? "")).not.toContain(sent);
  });

  it("drops an error code that is not in the enumerated set, so an echoed request cannot reach the message", async () => {
    const h = fakeHarper();
    let sent = "";
    const op = async (body: Record<string, any>) => {
      if (body.operation === "add_user") {
        sent = body.password;
        // The whole request, password included, in BOTH message and code.
        const err = new Error(JSON.stringify(body));
        (err as any).code = JSON.stringify(body);
        throw err;
      }
      return h.op(body);
    };
    const err = await ensureFlairAgentAccount(op).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(sent.length).toBeGreaterThanOrEqual(32);
    expect((err as Error).message).toContain("add_user failed");
    expect((err as Error).message).not.toContain(sent);
    expect((err as Error).message).not.toContain('password":');
  });

  it("omits a code that is not one of the known operation codes, even an uppercase base64url-shaped one", async () => {
    const h = fakeHarper();
    // 43 characters, uppercase base64url alphabet: matches the round-4 shape check.
    const shaped = "A".repeat(20) + "Z9_".repeat(7) + "QQ";
    let sent = "";
    const op = async (body: Record<string, any>) => {
      if (body.operation === "add_user") {
        sent = body.password;
        // The password-shaped code alongside a request that also echoes the password.
        throw Object.assign(new Error(JSON.stringify(body)), { code: shaped });
      }
      return h.op(body);
    };
    const err = await ensureFlairAgentAccount(op).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(sent.length).toBeGreaterThanOrEqual(32);
    expect((err as Error).message).toBe("add_user failed");
    expect((err as Error).message).not.toContain(shaped);
    expect((err as Error).message).not.toContain(sent);
  });

  it("keeps a known status or code in the message, without the echoed request text", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: 503 }, "add_user failed: HTTP 503"],
      [{ code: "ECONNREFUSED" }, "add_user failed: ECONNREFUSED"],
    ];
    for (const [extra, expected] of cases) {
      const h = fakeHarper();
      let sent = "";
      const op = async (body: Record<string, any>) => {
        if (body.operation === "add_user") {
          sent = body.password;
          // The request text is echoed alongside the status/code; neither the
          // password nor that text may reach the message.
          throw Object.assign(new Error(JSON.stringify(body)), extra);
        }
        return h.op(body);
      };
      const err = await ensureFlairAgentAccount(op).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(sent.length).toBeGreaterThanOrEqual(32);
      expect((err as Error).message).toBe(expected);
      expect((err as Error).message).not.toContain(sent);
      expect((err as Error).message).not.toContain('password":');
    }
  });

  it("a user whose role does not resolve is given the role; its password is kept", async () => {
    const h = fakeHarper({ roles: [canonicalRole()], users: [agentUser({ role: "dropped-role-id" })] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual(["alter_user"]);
    const alter = h.calls.find((c) => c.operation === "alter_user")!;
    expect(alter).toEqual({ operation: "alter_user", username: AGENT_USER, role: ROLE_NAME, active: true });
    expect(h.users[0]).toEqual(agentUser());
  });

  it("an inactive user is made active", async () => {
    const h = fakeHarper({ roles: [canonicalRole()], users: [agentUser({ active: false })] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual(["alter_user"]);
    expect(h.users[0]).toEqual(agentUser());
  });

  it("a user carrying another role is given the flair_agent role", async () => {
    const other: FakeRole = { id: "other", role: "other", permission: { super_user: false } };
    const h = fakeHarper({ roles: [canonicalRole(), other], users: [agentUser({ role: "other" })] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual(["alter_user"]);
    expect(h.users[0].role).toBe(ROLE_NAME);
  });

  it("a role with other grants is aligned to the exact grants", async () => {
    const h = fakeHarper({ roles: [{ id: "role-row-7", role: ROLE_NAME, permission: { super_user: false, flair: { tables: {} } } }], users: [agentUser({ role: "role-row-7" })] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual(["alter_role"]);
    expect(h.roles[0].permission).toEqual(FLAIR_AGENT_PERMISSION);
  });
  it("a role whose grants are equal but have a different key order is left untouched", async () => {
    // Same values, keys inserted in the reverse order at all three levels.
    const reorder = (value: Record<string, any>) =>
      Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, inner]));
    const permission = reorder({
      super_user: false,
      structure_user: false,
      flair: { tables: reorder(Object.fromEntries(Object.entries((FLAIR_AGENT_PERMISSION as any).flair.tables).map(([name, t]) => [name, reorder(t as Record<string, any>)]))) },
    });
    const h = fakeHarper({ roles: [{ id: "role-row-8", role: ROLE_NAME, permission }], users: [agentUser({ role: "role-row-8" })] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual([]);
    expect(writesIn(h.calls)).toEqual([]);
  });

  it("an account already provisioned is only read: no write operation", async () => {
    const h = fakeHarper({ roles: [canonicalRole()], users: [agentUser()] });
    expect((await ensureFlairAgentAccount(h.op)).writes).toEqual([]);
    expect(writesIn(h.calls)).toEqual([]);
  });

  it("two parallel calls on an empty instance converge to one role and one user", async () => {
    const h = fakeHarper();
    const results = await Promise.all([ensureFlairAgentAccount(h.op), ensureFlairAgentAccount(h.op)]);
    expect(h.roles).toEqual([canonicalRole()]);
    expect(h.users.map((u) => u.username)).toEqual([AGENT_USER]);
    expect(h.users[0]).toMatchObject({ role: ROLE_NAME, active: true });
    // One add_user succeeded; the other call's was answered "already exists".
    expect(results.flatMap((r) => r.writes).filter((w) => w === "add_user")).toHaveLength(1);
  });

  it("an add_role answered 'already exists' re-reads and aligns the role another writer added", async () => {
    const h = fakeHarper();
    const racing = async (body: Record<string, any>) => {
      if (body.operation === "add_role") {
        h.roles.push({ id: ROLE_NAME, role: ROLE_NAME, permission: { super_user: false } });
        throw new Error(`A role with name '${ROLE_NAME}' already exists`);
      }
      return h.op(body);
    };
    const { writes } = await ensureFlairAgentAccount(racing);
    expect(writes).toEqual(["alter_role", "add_user"]);
    expect(h.roles).toEqual([canonicalRole()]);
  });

  it("an add_user answered 'already exists' re-reads and repairs the user another writer added", async () => {
    const h = fakeHarper({ roles: [canonicalRole()] });
    const racing = async (body: Record<string, any>) => {
      if (body.operation === "add_user") {
        h.users.push(agentUser({ password: "other-writer", active: false }));
        throw new Error(`User ${AGENT_USER} already exists`);
      }
      return h.op(body);
    };
    expect((await ensureFlairAgentAccount(racing)).writes).toEqual(["alter_user"]);
    expect(h.users).toEqual([agentUser({ password: "other-writer" })]);
  });

  it("an add_role answered 'already exists' whose re-read still omits the role is refused", async () => {
    const h = fakeHarper();
    const vanished = async (body: Record<string, any>) => {
      if (body.operation === "add_role") throw new Error(`A role with name '${ROLE_NAME}' already exists`);
      return h.op(body);
    };
    await expect(ensureFlairAgentAccount(vanished)).rejects.toThrow("does not list it");
    expect(h.roles).toEqual([]);
  });

  it("an add_user answered 'already exists' whose re-read still omits the user is refused", async () => {
    const h = fakeHarper({ roles: [canonicalRole()] });
    const vanished = async (body: Record<string, any>) => {
      if (body.operation === "add_user") throw new Error(`User ${AGENT_USER} already exists`);
      return h.op(body);
    };
    await expect(ensureFlairAgentAccount(vanished)).rejects.toThrow("does not list it");
    expect(h.users).toEqual([]);
  });

  it("a failing operation is thrown naming the operation; nothing after it runs", async () => {
    const h = fakeHarper();
    const failing = async (body: Record<string, any>) => {
      if (body.operation === "add_user") throw new Error("injected failure");
      return h.op(body);
    };
    const err = await ensureFlairAgentAccount(failing).then(() => null, (e: unknown) => e);
    expect((err as Error).message).toBe("add_user failed");
    expect((err as Error).message).not.toContain("injected failure");
    expect(h.users).toEqual([]);
  });

  it("an unreadable list rejects provisioning without writing a user", async () => {
    // An unreadable list_roles comes before any write; an unreadable list_users comes after add_role.
    for (const [bad, writes] of [["list_roles", []], ["list_users", ["add_role"]]] as const) {
      const h = fakeHarper();
      const unreadable = async (body: Record<string, any>) => (body.operation === bad ? { error: "not a list" } : h.op(body));
      await expect(ensureFlairAgentAccount(unreadable)).rejects.toThrow(`${bad} did not return a list`);
      expect(h.users).toEqual([]);
      expect(writesIn(h.calls)).toEqual([...writes]);
    }
  });

  it("two roles named flair_agent are refused before any write", async () => {
    const h = fakeHarper({ roles: [canonicalRole(), { ...canonicalRole(), id: "second" }] });
    await expect(ensureFlairAgentAccount(h.op)).rejects.toThrow(`2 roles are named ${ROLE_NAME}`);
    expect(writesIn(h.calls)).toEqual([]);
  });

  it("a state the steps do not reach is thrown after two passes, naming it", async () => {
    // alter_user answers success but changes nothing: the read-back still finds the user inactive.
    const h = fakeHarper({ roles: [canonicalRole()], users: [agentUser({ active: false })] });
    let alters = 0;
    const inert = async (body: Record<string, any>) => {
      if (body.operation !== "alter_user") return h.op(body);
      alters++;
      return { message: "updated 0 of 1 records" };
    };
    await expect(ensureFlairAgentAccount(inert)).rejects.toThrow(`after provisioning, the ${AGENT_USER} user is inactive`);
    expect(alters).toBe(2);
  });
});

describe("agentAccountRefusalLine — the operator line for each state", () => {
  const canonical = {
    active: true,
    username: AGENT_USER,
    role: { role: ROLE_NAME, permission: structuredClone(FLAIR_AGENT_PERMISSION) },
  };

  it("absent names the doctor check and the restart that creates the account", () => {
    expect(agentAccountRefusalLine(null, null)).toBe(
      "an agent request was refused: the flair-agent account is absent. Remedy: flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent); fix them, then flair restart creates the account at start",
    );
  });

  it("a throwing lookup that is not Harper's inactive rejection is lookup failed with its message", () => {
    expect(agentAccountRefusalLine({ username: AGENT_USER }, new Error("database connection inactive"))).toBe(
      "an agent request was refused: the flair-agent account is lookup failed. Remedy: the end of this line shows a shortened first line of the thrown message, or the returned username value; a fresh signed request that reaches this check looks the account up again, and flair doctor checks the role and user and reports any problems it finds when it can read the operations API Lookup result: database connection inactive",
    );
  });

  it("Harper's inactive-user rejection is the inactive line, with no lookup result", () => {
    const line = agentAccountRefusalLine(null, Object.assign(new Error("Cannot complete request: User is inactive"), { statusCode: 401 }));
    expect(line).toBe(
      "an agent request was refused: the flair-agent account is inactive. Remedy: flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)",
    );
    expect(line).not.toContain(" Lookup result:");
  });

  it("a lookup that returns another user names that user", () => {
    expect(agentAccountRefusalLine({ active: true, username: "someone-else", role: { role: ROLE_NAME } }, null)).toBe(
      "an agent request was refused: the flair-agent account is lookup failed. Remedy: the end of this line shows a shortened first line of the thrown message, or the returned username value; a fresh signed request that reaches this check looks the account up again, and flair doctor checks the role and user and reports any problems it finds when it can read the operations API Lookup result: returned user someone-else",
    );
  });

  it("keeps the lookup message's first line only", () => {
    const line = agentAccountRefusalLine({ username: AGENT_USER }, new Error("first line\nsecond line"));
    expect(line).toContain("Lookup result: first line");
    expect(line).not.toContain("second line");
  });

  it("inactive names the restart and the doctor check that follows it", () => {
    expect(agentAccountRefusalLine({ ...canonical, active: false }, null)).toBe(
      "an agent request was refused: the flair-agent account is inactive. Remedy: flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)",
    );
  });

  it("other role names the restart and the doctor check that follows it", () => {
    expect(agentAccountRefusalLine({ ...canonical, role: { role: "another_role", permission: {} } }, null)).toBe(
      "an agent request was refused: the flair-agent account is other role. Remedy: flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)",
    );
  });

  it("other grants names the restart and the doctor check that follows it", () => {
    expect(agentAccountRefusalLine(canonical, null)).toBe(
      "an agent request was refused: the flair-agent account is other grants. Remedy: flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)",
    );
  });
});

describe("isProvisionedAgentAccount — the remaining system grant branches", () => {
  const withSystem = (system: unknown) => ({
    active: true,
    username: AGENT_USER,
    role: { role: ROLE_NAME, permission: { ...structuredClone(FLAIR_AGENT_PERMISSION), system } },
  });

  it("false for a table grant with update true", () => {
    expect(isProvisionedAgentAccount(withSystem({ tables: { User: { update: true } } }))).toBe(false);
  });

  it("false for a table grant with delete true", () => {
    expect(isProvisionedAgentAccount(withSystem({ tables: { User: { delete: true } } }))).toBe(false);
  });

  it("false for an unknown key inside a table entry", () => {
    expect(isProvisionedAgentAccount(withSystem({ tables: { User: { read: false, write: false } } }))).toBe(false);
  });

  it("false for system with no tables", () => {
    expect(isProvisionedAgentAccount(withSystem({}))).toBe(false);
  });
});

describe("flairAgentAccountProblems — what flair doctor reports", () => {
  const roles = (...rows: FakeRole[]) => rows;
  const usersOf = (h: ReturnType<typeof fakeHarper>) => h.op({ operation: "list_users" });

  it("names each failing state", async () => {
    expect(flairAgentAccountProblems([], [])).toEqual(["role-missing", "user-missing"]);
    const roleLess = fakeHarper({ roles: [canonicalRole()], users: [agentUser({ role: "gone" })] });
    expect(flairAgentAccountProblems(roles(canonicalRole()), await usersOf(roleLess))).toEqual(["user-role-less"]);
    const inactive = fakeHarper({ roles: [canonicalRole()], users: [agentUser({ active: false })] });
    expect(flairAgentAccountProblems(roles(canonicalRole()), await usersOf(inactive))).toEqual(["user-inactive"]);
    const drift = { ...canonicalRole(), permission: { super_user: false } };
    const drifted = fakeHarper({ roles: [drift], users: [agentUser()] });
    expect(flairAgentAccountProblems(roles(drift), await usersOf(drifted))).toEqual(["role-grants-differ"]);
    const dup = fakeHarper({ roles: [canonicalRole()], users: [agentUser()] });
    expect(flairAgentAccountProblems(roles(canonicalRole(), { ...canonicalRole(), id: "second" }), await usersOf(dup))).toEqual(["role-duplicated"]);
    const ok = fakeHarper({ roles: [canonicalRole()], users: [agentUser()] });
    expect(flairAgentAccountProblems(roles(canonicalRole()), await usersOf(ok))).toEqual([]);
  });

  it("an answer that is not a list throws rather than reading as a state", () => {
    expect(() => flairAgentAccountProblems({ error: "x" }, [])).toThrow("list_roles did not return a list");
    expect(() => flairAgentAccountProblems([], { error: "x" })).toThrow("list_users did not return a list");
  });

  it("a read failure that echoes a password-carrying request is reported without the password or its field name", async () => {
    const password = "generated-agent-password-3276";
    const echo = async (body: Record<string, any>): Promise<unknown> => {
      const request = JSON.stringify({ operation: "add_user", username: AGENT_USER, password });
      // The read's error carries the request text in its code as well as its message.
      throw Object.assign(new Error(request), { code: request });
    };
    const err = await readFlairAgentAccountProblems(echo).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(password);
    expect((err as Error).message).not.toContain('password":');
  });

  it("describes the problems and names a remedy", () => {
    expect(describeFlairAgentAccountProblems(["user-missing", "user-inactive"])).toBe(`the ${AGENT_USER} user does not exist; the ${AGENT_USER} user is inactive`);
    expect(flairAgentAccountRemedy(["user-missing"])).toContain("flair restart");
    expect(flairAgentAccountRemedy(["role-duplicated"])).toContain("drop_role");
  });
});
