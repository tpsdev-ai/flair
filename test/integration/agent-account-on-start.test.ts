/**
 * Successful provisioning at server start leaves the agent account in place: the `flair_agent` role with
 * this release's grants and the active `flair-agent` user carrying it
 * (resources/flair-agent-role-boot.ts, src/lib/flair-agent-role.ts).
 *
 * One real Harper, started from a composed copy of the built component that
 * adds the Memory read identity recorder (test/fixtures/agent-identity-probe),
 * and restarted on the same data directory:
 *   1. a fresh start: role and user read back through the ops API; the first
 *      verified non-admin agent request runs as the `flair-agent` user; the
 *      agents' usual operations succeed under it; `flair doctor` passes the
 *      account, reports it NOT RUN when the instance refuses its credential,
 *      and UNVERIFIED with no admin credential or an admin-pass file it
 *      refuses to read; two parallel provisioning calls converge;
 *   2. a restart over a role with other grants and an inactive user whose role
 *      no longer exists: both repaired;
 *   3. a second restart: no write (no provisioning log line, records unchanged);
 *   4. a restart with two roles named flair_agent: the provisioning fails with
 *      a `[flair-agent-role]` log line, the server keeps serving, and
 *      `flair doctor` reports a failing Agent account check.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { nodeBin } from "../helpers/node-runtime";
import { ensureCliBuild } from "../helpers/build-cli-once";
import {
  FLAIR_AGENT_PERMISSION,
  FLAIR_AGENT_ROLE_NAME,
  FLAIR_AGENT_USERNAME,
  ensureFlairAgentAccount,
  flairAgentAccountProblems,
  isAlreadyExists,
  type RoleOperation,
} from "../../src/lib/flair-agent-role";

const CLI = join(process.cwd(), "dist", "cli.js");
const RESTART_BUDGET_MS = HARPER_STOP_BUDGET_MS + HARPER_START_BUDGET_MS + 60_000;

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}
const agent = mkAgent("agent-a");

let component: ProbeComponent;
let installDir: string;
let home: string;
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

/**
 * The ops API's answer to a Basic credential. Harper authenticates a user with
 * no operations grant and answers 403; a wrong password answers 401. So the
 * stored password is the one that answers 403.
 */
async function opsStatus(user: string, pass: string): Promise<number> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${user}:${pass}`) },
    body: JSON.stringify({ operation: "list_roles" }),
    signal: AbortSignal.timeout(15_000),
  });
  await res.text().catch(() => "");
  return res.status;
}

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

function roleRows(roles: unknown): any[] {
  return (roles as any[]).filter((r) => r.role === FLAIR_AGENT_ROLE_NAME);
}
function userRow(users: unknown): any {
  return (users as any[]).find((u) => u.username === FLAIR_AGENT_USERNAME);
}
async function problems() {
  return flairAgentAccountProblems(await ops({ operation: "list_roles" }), await ops({ operation: "list_users" }));
}
function accountLog(): string[] {
  return (harper.getLog?.() ?? "").split("\n").filter((line) => line.includes("[flair-agent-role]"));
}

/** `flair doctor` against this instance, with an isolated HOME; `adminPass` null runs it with no admin password in the environment. */
function doctor(adminPass: string | null = harper.admin.password): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USERPROFILE: home,
      FLAIR_URL: "",
      FLAIR_TOKEN: "",
      NO_COLOR: "1",
    };
    delete env.FLAIR_ADMIN_PASS;
    delete env.HDB_ADMIN_PASSWORD;
    if (adminPass !== null) env.FLAIR_ADMIN_PASS = adminPass;
    delete env.FLAIR_OPS_PORT;
    delete env.FLAIR_AGENT_ID;
    delete env.FLAIR_ADMIN_USER;
    mkdirSync(join(home, ".flair"), { recursive: true });
    writeFileSync(join(home, ".flair", "config.yaml"), `port: ${new URL(harper.httpURL).port}\nopsPort: ${new URL(harper.opsURL).port}\n`);
    const child = spawn(nodeBin({ env }), [CLI, "doctor", "--port", new URL(harper.httpURL).port], { env, timeout: 90_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) { reject(new Error(`flair doctor overran: ${signal}\n${stdout}`)); return; }
      resolve({ code, stdout, stderr });
    });
  });
}
function agentAccountLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.includes("Agent account:"));
}
/** The issue count in doctor's summary line (the last "N issue(s) found" or "No issues found"). */
function issueCount(stdout: string): number {
  const all = [...stdout.matchAll(/(\d+) issues? found|No issues found/g)];
  if (all.length === 0) throw new Error(`no issue summary in doctor output:\n${stdout}`);
  const last = all[all.length - 1];
  return last[1] === undefined ? 0 : Number(last[1]);
}

let firstRead: { status: number; text: string };

beforeAll(async () => {
  ensureCliBuild();
  component = componentWithReplayProbe({ probe: AGENT_IDENTITY_PROBE });
  installDir = mkdtempSync(join(tmpdir(), "flair-test-agent-account-"));
  home = mkdtempSync(join(tmpdir(), "flair-test-agent-account-home-"));
  await start();
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
  });
  // The first verified non-admin agent request after the start.
  firstRead = await signed("GET", `/Memory/${agent.id}-first-read`);
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  try {
    if (harper) await stopHarper(harper, { keepInstallDir: true });
  } finally {
    // The instance runs on a directory this file created: remove it, the doctor HOME and the component copy.
    if (installDir) rmSync(installDir, { recursive: true, force: true });
    if (home) rmSync(home, { recursive: true, force: true });
    component?.cleanup();
  }
}, HARPER_STOP_BUDGET_MS);

describe("a fresh start", () => {
  test("provisions the flair_agent role with the exact grants and an active flair-agent user carrying it", async () => {
    const roles = roleRows(await ops({ operation: "list_roles" }));
    expect(roles).toHaveLength(1);
    expect(roles[0].permission).toEqual(FLAIR_AGENT_PERMISSION);
    const user = userRow(await ops({ operation: "list_users" }));
    expect(user?.active).toBe(true);
    expect(user?.role?.role).toBe(FLAIR_AGENT_ROLE_NAME);
    expect(user?.role?.id).toBe(roles[0].id);
    expect(accountLog().some((l) => l.includes("the agent account was provisioned"))).toBe(true);
  });

  test("Harper's answers to a duplicate add_role and add_user are classified as already exists", async () => {
    const roleError = await ops({ operation: "add_role", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION })
      .then(() => null, (e: unknown) => e);
    expect(roleError, "add_role for the existing role must answer an error").toBeInstanceOf(Error);
    expect(isAlreadyExists(roleError)).toBe(true);

    const userError = await ops({ operation: "add_user", username: FLAIR_AGENT_USERNAME, password: "duplicate-check-only", role: FLAIR_AGENT_ROLE_NAME, active: true })
      .then(() => null, (e: unknown) => e);
    expect(userError, "add_user for the existing user must answer an error").toBeInstanceOf(Error);
    expect(isAlreadyExists(userError)).toBe(true);
  }, 60_000);

  test("the first verified non-admin agent request after the start runs as the flair-agent user", () => {
    expect(firstRead.status, firstRead.text).not.toBe(401);
    const reads = identityReads().filter((r) => r.tpsAgent === agent.id);
    expect(reads.length, `no Memory read was recorded; first read answered ${firstRead.status}`).toBeGreaterThan(0);
    const { tpsAgent, username, role, superUser } = reads[0];
    expect({ tpsAgent, username, role, superUser }).toEqual({ tpsAgent: agent.id, username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, superUser: false });
  });

  test("the agents' usual operations succeed under that user: memory write, search and get, soul get, presence", async () => {
    const id = `${agent.id}-mem-${randomUUID().slice(0, 8)}`;
    const put = await signed("PUT", `/Memory/${id}`, { id, agentId: agent.id, content: "a note about vector search", durability: "standard" });
    expect([200, 204], `memory write: ${put.status} ${put.text.slice(0, 300)}`).toContain(put.status);
    const search = await signed("POST", "/SemanticSearch", { agentId: agent.id, q: "vector search", limit: 5 });
    expect(search.status, `memory search: ${search.text.slice(0, 300)}`).toBe(200);
    expect(Array.isArray(JSON.parse(search.text).results)).toBe(true);
    const get = await signed("GET", `/Memory/${id}`);
    expect(get.status, `memory get: ${get.text.slice(0, 300)}`).toBe(200);
    expect(JSON.parse(get.text).content).toBe("a note about vector search");

    // The CLI re-embed's agent-signed two-field PATCH of the agent's own row.
    const patch = await signed("PATCH", `/Memory/${id}`, { embedding: null, embeddingModel: null });
    expect([200, 204], `memory patch: ${patch.status} ${patch.text.slice(0, 300)}`).toContain(patch.status);
    const patched = await signed("GET", `/Memory/${id}`);
    expect(patched.status, `memory read after patch: ${patched.text.slice(0, 300)}`).toBe(200);
    expect(JSON.parse(patched.text).content).toBe("a note about vector search");

    // A soul entry is written with operator credentials (the soul write policy) and read by the agent.
    const soulId = `${agent.id}:role`;
    const soulPath = `/Soul/${encodeURIComponent(soulId)}`;
    const soulSet = await fetch(`${harper.httpURL}${soulPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
      body: JSON.stringify({ id: soulId, agentId: agent.id, key: "role", value: "test agent", createdAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(30_000),
    });
    expect([200, 201, 204], `soul set: ${soulSet.status} ${(await soulSet.text()).slice(0, 300)}`).toContain(soulSet.status);
    const soulGet = await signed("GET", soulPath);
    expect(soulGet.status, `soul get: ${soulGet.text.slice(0, 300)}`).toBe(200);
    expect(JSON.parse(soulGet.text).value).toBe("test agent");

    const presence = await signed("POST", "/Presence", { activity: "coding", currentTask: "provisioning test" });
    expect(presence.status, `presence: ${presence.text.slice(0, 300)}`).toBe(200);

    const reads = identityReads().filter((r) => r.tpsAgent === agent.id);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect([read.username, read.role, read.superUser]).toEqual([FLAIR_AGENT_USERNAME, FLAIR_AGENT_ROLE_NAME, false]);
  }, 60_000);

  test("flair doctor passes the Agent account check", async () => {
    const { stdout, stderr } = await doctor();
    const lines = agentAccountLines(stdout);
    expect(lines, `${stdout}\n${stderr}`).toHaveLength(1);
    expect(lines[0]).toContain("Agent account: flair_agent role and active flair-agent user present");
  }, 120_000);

  test("flair doctor with a credential the instance refuses reports the Agent account check NOT RUN", async () => {
    const { stdout, stderr } = await doctor(`${harper.admin.password}-refused`);
    const lines = agentAccountLines(stdout);
    expect(lines, `${stdout}\n${stderr}`).toHaveLength(1);
    expect(lines[0]).toContain("Agent account: NOT RUN");
  }, 120_000);

  test("flair doctor with no admin credential reports the Agent account check UNVERIFIED", async () => {
    expect(existsSync(join(home, ".flair", "admin-pass")), "the doctor HOME holds no admin-pass file").toBe(false);
    const { stdout, stderr } = await doctor(null);
    const lines = agentAccountLines(stdout);
    expect(lines, `${stdout}\n${stderr}`).toHaveLength(1);
    expect(lines[0]).toContain("Agent account: UNVERIFIED (could not read roles and users via the ops API)");
  }, 120_000);

  test("flair doctor with an admin-pass file it refuses to read reports the Agent account check UNVERIFIED", async () => {
    const passFile = join(home, ".flair", "admin-pass");
    mkdirSync(join(home, ".flair"), { recursive: true });
    writeFileSync(passFile, harper.admin.password, { mode: 0o644 });
    chmodSync(passFile, 0o644);
    try {
      const { stdout, stderr } = await doctor(null);
      const lines = agentAccountLines(stdout);
      expect(lines, `${stdout}\n${stderr}`).toHaveLength(1);
      expect(lines[0]).toContain("Agent account: UNVERIFIED (could not probe — ");
      expect(lines[0]).toContain(passFile);
    } finally {
      rmSync(passFile, { force: true });
    }
  }, 120_000);

  test("two parallel provisioning calls on an instance without the account converge to one role and one user", async () => {
    await ops({ operation: "drop_user", username: FLAIR_AGENT_USERNAME });
    const roleId = roleRows(await ops({ operation: "list_roles" }))[0].id;
    await ops({ operation: "drop_role", id: roleId });
    expect(await problems()).toEqual(["role-missing", "user-missing"]);

    await Promise.all([ensureFlairAgentAccount(ops), ensureFlairAgentAccount(ops)]);

    expect(roleRows(await ops({ operation: "list_roles" }))).toHaveLength(1);
    expect((await ops({ operation: "list_users" }) as any[]).filter((u) => u.username === FLAIR_AGENT_USERNAME)).toHaveLength(1);
    expect(await problems()).toEqual([]);
  }, 60_000);
});

describe("restarts", () => {
  test("a role with other grants and an inactive user whose role no longer exists are repaired at start, keeping its password", async () => {
    const knownPassword = "known-agent-password-3276";
    const roleId = roleRows(await ops({ operation: "list_roles" }))[0].id;
    await ops({ operation: "alter_role", id: roleId, role: FLAIR_AGENT_ROLE_NAME, permission: {} });
    // A user left pointing at a dropped role: a role may only be dropped once no active user carries it.
    await ops({ operation: "add_role", role: "agent_account_scratch", permission: { super_user: false } });
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, password: knownPassword, role: FLAIR_AGENT_ROLE_NAME, active: true });
    await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: "agent_account_scratch", active: false });
    const scratchId = (await ops({ operation: "list_roles" }) as any[]).find((r) => r.role === "agent_account_scratch").id;
    await ops({ operation: "drop_role", id: scratchId });
    const before = userRow(await ops({ operation: "list_users" }));
    expect(before.active).toBe(false);
    expect(before.role?.role).toBeUndefined();
    expect(await problems()).toEqual(["role-grants-differ", "user-role-less", "user-inactive"]);

    await restart();

    expect(await problems()).toEqual([]);
    // The repair changed role and active only: the known password still authenticates.
    expect(await opsStatus(FLAIR_AGENT_USERNAME, knownPassword), "the repaired account must still authenticate with the password it had").toBe(403);
    expect(await opsStatus(FLAIR_AGENT_USERNAME, `${knownPassword}-wrong`)).toBe(401);
    const after = userRow(await ops({ operation: "list_users" }));
    expect(after.active).toBe(true);
    expect(after.role?.role).toBe(FLAIR_AGENT_ROLE_NAME);
    const lines = accountLog();
    expect(lines.some((l) => l.includes("the agent account was provisioned (alter_role, alter_user)")), lines.join("\n")).toBe(true);
    expect(roleRows(await ops({ operation: "list_roles" }))[0].permission).toEqual(FLAIR_AGENT_PERMISSION);
  }, RESTART_BUDGET_MS);

  test("a restart over a provisioned account writes nothing", async () => {
    const roleBefore = roleRows(await ops({ operation: "list_roles" }))[0];
    const userBefore = userRow(await ops({ operation: "list_users" }));
    await restart();
    const roleAfter = roleRows(await ops({ operation: "list_roles" }))[0];
    const userAfter = userRow(await ops({ operation: "list_users" }));
    expect(accountLog()).toEqual([]);
    expect(roleAfter.__updatedtime__).toBe(roleBefore.__updatedtime__);
    expect(userAfter.__updatedtime__).toBe(userBefore.__updatedtime__);
    expect(roleBefore.__updatedtime__).toBeDefined();
    expect(userBefore.__updatedtime__).toBeDefined();
  }, RESTART_BUDGET_MS);

  test("a provisioning failure is logged, the server keeps serving, and flair doctor reports the failing check", async () => {
    // A second role named flair_agent: provisioning refuses to choose between them.
    await ops({ operation: "add_role", role: "agent_account_shadow", permission: FLAIR_AGENT_PERMISSION });
    await ops({ operation: "alter_role", id: "agent_account_shadow", role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION });
    expect(roleRows(await ops({ operation: "list_roles" }))).toHaveLength(2);

    await restart();

    const lines = accountLog();
    expect(lines.some((l) => l.includes("the agent account could not be provisioned")), lines.join("\n")).toBe(true);
    expect(lines.some((l) => l.includes(`2 roles are named ${FLAIR_AGENT_ROLE_NAME}`)), lines.join("\n")).toBe(true);

    const health = await fetch(`${harper.httpURL}/Health`, { signal: AbortSignal.timeout(15_000) });
    expect(health.status).toBe(200);
    const read = await signed("GET", `/Memory/${agent.id}-after-failure`);
    expect([401, 403, 500, 503], `agent read after the failure: ${read.status} ${read.text.slice(0, 300)}`).not.toContain(read.status);

    const failing = await doctor();
    const doctorLines = agentAccountLines(failing.stdout);
    expect(doctorLines, `${failing.stdout}\n${failing.stderr}`).toHaveLength(1);
    expect(doctorLines[0]).toContain(`Agent account: more than one role is named ${FLAIR_AGENT_ROLE_NAME}`);
    expect(failing.stdout).toContain("drop_role");

    // The same instance with the second role removed: the check passes, and the count is one lower.
    await ops({ operation: "drop_role", id: "agent_account_shadow" });
    const passing = await doctor();
    expect(agentAccountLines(passing.stdout)[0]).toContain("Agent account: flair_agent role and active flair-agent user present");
    expect(issueCount(failing.stdout)).toBe(issueCount(passing.stdout) + 1);
  }, 420_000);
});
