/**
 * A signed request from an agent that is not an admin runs as the provisioned
 * `flair-agent` account only when that account is active, named `flair-agent`,
 * carries the `flair_agent` role and this release's grants, and holds no other
 * grant. Otherwise an HTTP request is answered 503 `agent_account_unavailable`
 * before any resource runs, and a WebSocket connection is closed.
 *
 * One real Harper, started from a composed copy of the built component that
 * adds the Memory read identity recorder (test/fixtures/agent-identity-probe):
 * the account set up normally, then set inactive, given another role, given
 * altered grants, and absent after a restart whose start-time setup fails.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";
import { AGENT_IDENTITY_PROBE, componentWithReplayProbe, type ProbeComponent } from "../helpers/component-with-replay-probe";
import { ensureCliBuild } from "../helpers/build-cli-once";
import {
  FLAIR_AGENT_PERMISSION,
  FLAIR_AGENT_ROLE_NAME,
  FLAIR_AGENT_USERNAME,
  agentAccountState,
  flairAgentAccountProblems,
  isProvisionedAgentAccount,
  type RoleOperation,
} from "../../src/lib/flair-agent-role";

const RESTART_BUDGET_MS = HARPER_STOP_BUDGET_MS + HARPER_START_BUDGET_MS + 60_000;

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}
const agent = mkAgent("agent-a");

let component: ProbeComponent;
let installDir: string;
let harper: HarperInstance;

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const port = Number(new URL(url).port);
    if (h.external || port === 9925 || port === 9926) throw new Error(`refusing to run against ${url}: not an instance this test started`);
  }
}

async function start(): Promise<void> {
  harper = await startHarper({
    cwd: component.dir,
    harperBinDir: component.sourceRoot,
    installDir,
    // An ambient admin designation would turn the fixture agent into an admin
    // and skip the account gate. This file's server runs without one.
    serverEnv: { FLAIR_ADMIN_AGENTS: undefined },
  });
  assertOwnInstance(harper);
}

async function restart(): Promise<void> {
  await stopHarper(harper, { keepInstallDir: true });
  await start();
}

/** One operation on the instance's ops API as the admin. */
const ops: RoleOperation = async (body) => {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${String(body.operation)} returned ${res.status}: ${text}`);
  return JSON.parse(text);
};

async function signed(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method,
    headers: {
      Authorization: ed25519Header(method, path),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

function ed25519Header(method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** The `[flair-agent-role]` refusal lines the running instance logged. */
function refusalLines(): string[] {
  return (harper.getLog?.() ?? "").split("\n").filter((line) => line.includes("an agent request was refused"));
}

/** Wait for the refusal line that follows `previousCount` earlier ones. */
async function waitForLastRefusal(previousCount: number): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const lines = refusalLines();
    if (lines.length > previousCount) return lines[lines.length - 1];
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no new [flair-agent-role] refusal line after 5 s (${previousCount} before)`);
}

/** The id of the single role named `flair_agent`. */
async function flairAgentRoleId(): Promise<string> {
  const rows = await ops({ operation: "list_roles" }) as any[];
  const row = rows.find((r) => r.role === FLAIR_AGENT_ROLE_NAME);
  if (typeof row?.id !== "string" || row.id.length === 0) throw new Error("the flair_agent role has no id");
  return row.id;
}

/**
 * Open a signed WebSocket to `path` and report whether it opened and whether
 * it closed within the budget.
 */
function openSignedWebSocket(path: string): Promise<{ opened: boolean; closed: boolean }> {
  const url = harper.httpURL.replace(/^http/, "ws") + path;
  return new Promise((resolve) => {
    let opened = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (closed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ opened, closed });
    };
    const ws = new WebSocket(url, { headers: { Authorization: ed25519Header("GET", path) } } as any);
    timer = setTimeout(() => { try { ws.close(); } catch { /* already closed */ } finish(false); }, 10_000);
    ws.onopen = () => { opened = true; };
    ws.onclose = () => finish(true);
    ws.onerror = () => { /* a close follows */ };
  });
}

interface IdentityRead { tpsAgent: string | null; username: string | null; role: string | null; superUser: boolean }
function identityReads(): IdentityRead[] {
  const file = join(installDir, AGENT_IDENTITY_PROBE.out, "reads.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function agentReads(): IdentityRead[] {
  return identityReads().filter((r) => r.tpsAgent === agent.id);
}

beforeAll(async () => {
  ensureCliBuild();
  component = componentWithReplayProbe({ probe: AGENT_IDENTITY_PROBE });
  installDir = mkdtempSync(join(tmpdir(), "flair-test-agent-gate-"));
  await start();
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
  });
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  try {
    if (harper) await stopHarper(harper, { keepInstallDir: true });
  } finally {
    if (installDir) rmSync(installDir, { recursive: true, force: true });
    component?.cleanup();
  }
}, HARPER_STOP_BUDGET_MS);

describe("the agent account gate", () => {
  const RESTART_REMEDY =
    "flair restart (sets the account up again at start); if this state remains after the restart, flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent)";
  const ABSENT_REMEDY =
    "flair doctor checks the role and user and reports any problems it finds when it can read the operations API (for example, more than one role named flair_agent); fix them, then flair restart creates the account at start";

  test("a non-admin agent's signed Memory read runs as the flair-agent account", async () => {
    const before = agentReads().length;
    const res = await signed("GET", `/Memory/${agent.id}-gate-a`);
    expect(res.status, res.text).not.toBe(503);
    const reads = agentReads();
    expect(reads.length).toBeGreaterThan(before);
    const { username, role, superUser } = reads[reads.length - 1];
    expect({ username, role, superUser }).toEqual({ username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, superUser: false });
  });

  test("an inactive flair-agent account answers 503 before any resource runs", async () => {
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: false });
    try {
      const before = agentReads().length;
      const refusals = refusalLines().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-b`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is inactive. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
    }
  });

  test("a WebSocket connection is closed while the account is unavailable", async () => {
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: false });
    try {
      const refusals = refusalLines().length;
      const outcome = await openSignedWebSocket("/FeedMemories");
      expect(outcome.closed, "the refused connection must close").toBe(true);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is inactive. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
    }
  }, 15_000);

  test("a flair-agent account carrying another role answers 503 before any resource runs", async () => {
    await ops({ operation: "add_role", role: "agent_account_other_3290", permission: FLAIR_AGENT_PERMISSION });
    try {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: "agent_account_other_3290", active: true });
      const before = agentReads().length;
      const refusals = refusalLines().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-c`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is other role. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
      await ops({ operation: "drop_role", id: "agent_account_other_3290" });
    }
  });

  test("a flair-agent role with different flair grants answers 503 before any resource runs", async () => {
    const roleId = await flairAgentRoleId();
    const altered = structuredClone(FLAIR_AGENT_PERMISSION);
    altered.flair.tables.Memory.read = false;
    await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: altered });
    try {
      const before = agentReads().length;
      const refusals = refusalLines().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-drift-grants`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is other grants. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    }
  });

  test("a flair-agent role holding an elevated permission answers 503 before any resource runs", async () => {
    const roleId = await flairAgentRoleId();
    const elevated = structuredClone(FLAIR_AGENT_PERMISSION);
    elevated.structure_user = true;
    await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: elevated });
    try {
      const before = agentReads().length;
      const refusals = refusalLines().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-drift-elevated`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is other grants. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    }
  });

  test("a restart repairs a role with altered grants, and a fresh signed request to the same path then succeeds", async () => {
    const roleId = await flairAgentRoleId();
    const altered = structuredClone(FLAIR_AGENT_PERMISSION);
    altered.flair.tables.Memory.read = false;
    await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: altered });
    const path = `/Memory/${agent.id}-gate-restart-grants`;
    const refusals = refusalLines().length;
    const refused = await signed("GET", path);
    expect(refused.status).toBe(503);
    const line = await waitForLastRefusal(refusals);
    expect(line).toContain("the flair-agent account is other grants. Remedy: " + RESTART_REMEDY);

    await restart();

    const before = agentReads().length;
    const accepted = await signed("GET", path);
    expect(accepted.status, accepted.text).not.toBe(503);
    expect(agentReads().length).toBeGreaterThan(before);
  }, RESTART_BUDGET_MS);

  test("a restart repairs an inactive account, and a fresh signed request to the same path then succeeds", async () => {
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: false });
    const path = `/Memory/${agent.id}-gate-restart-inactive`;
    const refusals = refusalLines().length;
    const refused = await signed("GET", path);
    expect(refused.status).toBe(503);
    const line = await waitForLastRefusal(refusals);
    expect(line).toContain("the flair-agent account is inactive. Remedy: " + RESTART_REMEDY);

    await restart();

    const before = agentReads().length;
    const accepted = await signed("GET", path);
    expect(accepted.status, accepted.text).not.toBe(503);
    expect(agentReads().length).toBeGreaterThan(before);
  }, RESTART_BUDGET_MS);

  test("two roles named flair_agent keep an inactive account inactive across the restart", async () => {
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: false });
    await ops({ operation: "add_role", role: "agent_account_shadow_3290", permission: FLAIR_AGENT_PERMISSION });
    await ops({ operation: "alter_role", id: "agent_account_shadow_3290", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    await restart();
    try {
      const refusals = refusalLines().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-restart-duplicate`);
      expect(res.status).toBe(503);
      const line = await waitForLastRefusal(refusals);
      expect(line).toContain("the flair-agent account is inactive. Remedy: " + RESTART_REMEDY);
    } finally {
      await ops({ operation: "drop_role", id: "agent_account_shadow_3290" });
      await restart();
    }
  }, RESTART_BUDGET_MS * 2);

  test("an absent flair-agent account answers 503 before any resource runs", async () => {
    // Start-time setup fails when two roles are named flair_agent, and the agent
    // user is dropped first, so the account stays absent after the restart.
    await ops({ operation: "drop_user", username: FLAIR_AGENT_USERNAME });
    await ops({ operation: "add_role", role: "agent_account_shadow_3290", permission: FLAIR_AGENT_PERMISSION });
    await ops({ operation: "alter_role", id: "agent_account_shadow_3290", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    expect(await flairAgentAccountProblems(await ops({ operation: "list_roles" }), await ops({ operation: "list_users" })))
      .toEqual(["role-duplicated", "user-missing"]);

    await restart();

    const users = await ops({ operation: "list_users" });
    expect((users as any[]).find((u) => u.username === FLAIR_AGENT_USERNAME), "the account stays absent after the restart").toBeUndefined();

    const before = agentReads().length;
    const refusals = refusalLines().length;
    const res = await signed("GET", `/Memory/${agent.id}-gate-d`);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
    expect(agentReads().length).toBe(before);
    const line = await waitForLastRefusal(refusals);
    expect(line).toContain("the flair-agent account is absent. Remedy: " + ABSENT_REMEDY);
  }, RESTART_BUDGET_MS);
});

describe("isProvisionedAgentAccount", () => {
  const canonical = {
    active: true,
    username: FLAIR_AGENT_USERNAME,
    role: { role: FLAIR_AGENT_ROLE_NAME, name: FLAIR_AGENT_ROLE_NAME, permission: structuredClone(FLAIR_AGENT_PERMISSION) },
  };
  const withRole = (role: unknown) => ({ ...canonical, role });
  const withPermission = (permission: unknown) => withRole({ role: FLAIR_AGENT_ROLE_NAME, permission });

  test("true for the canonical account", () => {
    expect(isProvisionedAgentAccount(canonical)).toBe(true);
  });

  test("true for the canonical shape getuser returns on Harper", () => {
    // Measured on Harper 5.3.6: the user has username/active/role; the role has
    // id, role, hdb_user and record-time keys; permission has exactly
    // flair, structure_user, super_user and the added system block.
    const measured = {
      username: FLAIR_AGENT_USERNAME,
      active: true,
      role: {
        id: FLAIR_AGENT_ROLE_NAME,
        role: FLAIR_AGENT_ROLE_NAME,
        hdb_user: true,
        __createdtime__: 1,
        __updatedtime__: 2,
        permission: {
          super_user: false,
          structure_user: false,
          flair: structuredClone(FLAIR_AGENT_PERMISSION.flair),
          system: { tables: { hdb_user: { read: false, insert: false, update: false, delete: false, attribute_permissions: [] } } },
        },
      },
    };
    expect(isProvisionedAgentAccount(measured)).toBe(true);
  });

  test("false for a system table read grant", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: { tables: { User: { read: true } } } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for a system table insert grant", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: { tables: { User: { insert: true } } } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for a system table with attribute permissions", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: { tables: { User: { attribute_permissions: ["id"] } } } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for an extra key beside system tables", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: { tables: {}, operations: true } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for system true", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: true };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for system in array form", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: [] };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for null", () => {
    expect(isProvisionedAgentAccount(null)).toBe(false);
  });

  test("false for an inactive account", () => {
    expect(isProvisionedAgentAccount({ ...canonical, active: false })).toBe(false);
  });

  test("false for a different username", () => {
    expect(isProvisionedAgentAccount({ ...canonical, username: "flair-agent-2" })).toBe(false);
  });

  test("false for another role name", () => {
    expect(isProvisionedAgentAccount(withRole({ role: "another_role", permission: structuredClone(FLAIR_AGENT_PERMISSION) }))).toBe(false);
    expect(isProvisionedAgentAccount(withRole(null))).toBe(false);
  });

  test("false for super_user", () => {
    const superUser = structuredClone(FLAIR_AGENT_PERMISSION);
    superUser.super_user = true;
    expect(isProvisionedAgentAccount(withPermission(superUser))).toBe(false);
  });

  test("false for structure_user true", () => {
    const structureUser = structuredClone(FLAIR_AGENT_PERMISSION);
    structureUser.structure_user = true;
    expect(isProvisionedAgentAccount(withPermission(structureUser))).toBe(false);
  });

  test("false for structure_user in array form", () => {
    const structureUser: Record<string, unknown> = structuredClone(FLAIR_AGENT_PERMISSION);
    structureUser.structure_user = ["flair"];
    expect(isProvisionedAgentAccount(withPermission(structureUser))).toBe(false);
  });

  test("false for an operations grant", () => {
    const permission: Record<string, unknown> = structuredClone(FLAIR_AGENT_PERMISSION);
    permission.operations = { sql: true };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for a grant on another database", () => {
    const permission: Record<string, unknown> = structuredClone(FLAIR_AGENT_PERMISSION);
    permission.another_database = { tables: { Memory: { read: true } } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });

  test("false for different flair grants", () => {
    const permission = structuredClone(FLAIR_AGENT_PERMISSION);
    permission.flair.tables.Memory.read = false;
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });
});

describe("agentAccountState", () => {
  const canonical = {
    active: true,
    username: FLAIR_AGENT_USERNAME,
    role: { role: FLAIR_AGENT_ROLE_NAME, permission: structuredClone(FLAIR_AGENT_PERMISSION) },
  };

  test("a lookup error that is not an inactive user is lookup failed", () => {
    expect(agentAccountState({ username: FLAIR_AGENT_USERNAME }, new Error("the role could not be read"))).toBe("lookup failed");
  });

  test("Harper's inactive-user rejection is inactive", () => {
    expect(agentAccountState(null, Object.assign(new Error("Cannot complete request: User is inactive"), { statusCode: 401 }))).toBe("inactive");
  });

  test("a lookup with no returned user or role is absent", () => {
    expect(agentAccountState(null, null)).toBe("absent");
    expect(agentAccountState({ username: FLAIR_AGENT_USERNAME }, null)).toBe("absent");
  });

  test("a returned user with active not true is inactive before grants", () => {
    expect(agentAccountState({ ...canonical, active: false }, null)).toBe("inactive");
    expect(agentAccountState({ ...canonical, active: undefined, role: { role: "another_role", permission: {} } }, null)).toBe("inactive");
  });

  test("another role name is other role", () => {
    expect(agentAccountState({ ...canonical, role: { role: "another_role", permission: {} } }, null)).toBe("other role");
  });

  test("a returned user with another username is lookup failed before grants", () => {
    expect(agentAccountState({ active: true, username: "someone-else", role: { role: FLAIR_AGENT_ROLE_NAME, permission: {} } }, null)).toBe("lookup failed");
    expect(agentAccountState({ active: true, username: "someone-else", role: { role: "another_role" } }, null)).toBe("lookup failed");
  });

  test("the provisioned role name with other grants is other grants", () => {
    expect(agentAccountState(canonical, null)).toBe("other grants");
  });
});
