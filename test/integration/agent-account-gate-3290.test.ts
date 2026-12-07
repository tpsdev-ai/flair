/**
 * A signed request from an agent that is not an admin runs as the provisioned
 * `flair-agent` account only when that account is active, carries the
 * `flair_agent` role and this release's flair grants. In every other state the
 * request is answered 503 `agent_account_unavailable` before any resource runs.
 *
 * One real Harper, started from a composed copy of the built component that
 * adds the Memory read identity recorder (test/fixtures/agent-identity-probe):
 * the account set up normally, then set inactive, given another role, and
 * absent after a restart whose start-time setup fails.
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
  harper = await startHarper({ cwd: component.dir, harperBinDir: component.sourceRoot, installDir });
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
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.secretKey);
  const res = await fetch(`${harper.httpURL}${path}`, {
    method,
    headers: {
      Authorization: `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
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
      const res = await signed("GET", `/Memory/${agent.id}-gate-b`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
    } finally {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
    }
  });

  test("a flair-agent account carrying another role answers 503 before any resource runs", async () => {
    await ops({ operation: "add_role", role: "agent_account_other_3290", permission: FLAIR_AGENT_PERMISSION });
    try {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: "agent_account_other_3290", active: true });
      const before = agentReads().length;
      const res = await signed("GET", `/Memory/${agent.id}-gate-c`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
      expect(agentReads().length).toBe(before);
    } finally {
      await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
      await ops({ operation: "drop_role", id: "agent_account_other_3290" });
    }
  });

  test("an absent flair-agent account answers 503 before any resource runs", async () => {
    // Start-time setup fails when two roles are named flair_agent, and the agent
    // user is dropped first, so the account stays absent after the restart.
    await ops({ operation: "drop_user", username: FLAIR_AGENT_USERNAME });
    await ops({ operation: "add_role", role: "agent_account_shadow_3290", permission: FLAIR_AGENT_PERMISSION });
    await ops({ operation: "alter_role", id: "agent_account_shadow_3290", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    expect(await flairAgentAccountProblems(await ops({ operation: "list_roles" }), await ops({ operation: "list_users" })))
      .toEqual(["role-duplicated", "user-missing"]);

    await restart();

    const before = agentReads().length;
    const res = await signed("GET", `/Memory/${agent.id}-gate-d`);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.text)).toEqual({ error: "agent_account_unavailable" });
    expect(agentReads().length).toBe(before);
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

  test("true when the role carries extra system-table permissions beside the flair grants", () => {
    const permission = { ...structuredClone(FLAIR_AGENT_PERMISSION), system: { tables: { User: { read: true } } } };
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(true);
  });

  test("false for null", () => {
    expect(isProvisionedAgentAccount(null)).toBe(false);
  });

  test("false for an inactive account", () => {
    expect(isProvisionedAgentAccount({ ...canonical, active: false })).toBe(false);
  });

  test("false for another role name", () => {
    expect(isProvisionedAgentAccount(withRole({ role: "another_role", permission: structuredClone(FLAIR_AGENT_PERMISSION) }))).toBe(false);
    expect(isProvisionedAgentAccount(withRole(null))).toBe(false);
  });

  test("false for super_user or structure_user", () => {
    const superUser = structuredClone(FLAIR_AGENT_PERMISSION);
    superUser.super_user = true;
    expect(isProvisionedAgentAccount(withPermission(superUser))).toBe(false);
    const structureUser = structuredClone(FLAIR_AGENT_PERMISSION);
    structureUser.structure_user = true;
    expect(isProvisionedAgentAccount(withPermission(structureUser))).toBe(false);
  });

  test("false for different flair grants", () => {
    const permission = structuredClone(FLAIR_AGENT_PERMISSION);
    permission.flair.tables.Memory.read = false;
    expect(isProvisionedAgentAccount(withPermission(permission))).toBe(false);
  });
});
