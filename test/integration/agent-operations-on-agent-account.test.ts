/**
 * Every MCP tool's core operation succeeds for a non-admin agent under the
 * agent account a server start provisions (the `flair-agent` user with the
 * `flair_agent` role, src/lib/flair-agent-role.ts).
 *
 * One real Harper (the inproc-app fixture, Flair loaded as a sub-component).
 * A non-admin agent registered with a real Ed25519 key drives the shipped
 * stdio tool handlers (packages/flair-mcp/src/adapter-tools.ts) over the real
 * FlairClient, plus the presence heartbeat the MCP server sends
 * (packages/flair-mcp/src/presence.ts) and the agent's removal of its own
 * presence row. Each operation must succeed, and each write is read back
 * through the operations API. A grant change that refuses one of these
 * operations to the agent account fails here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { startHarper, stopHarper, HARPER_STOP_BUDGET_MS, type HarperInstance } from "../helpers/harper-lifecycle";
import { FlairClient } from "../../packages/flair-client/src/client.js";
import { STDIO_TOOL_HANDLERS } from "../../packages/flair-mcp/src/adapter-tools.ts";
import { buildPresenceBody } from "../../packages/flair-mcp/src/presence.ts";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");

const sfx = Date.now().toString(36);
const AGENT = `agent-a-${sfx}`;

let harper: HarperInstance;
let appDir = "";
let keyDir = "";
let client: FlairClient;

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    expect(["127.0.0.1", "localhost"], url).toContain(u.hostname);
    expect(["9925", "9926"], `${url} must be this test's own Harper`).not.toContain(u.port);
  }
}

const adminAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function ops(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

async function fleet(op: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ op, ...body }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AgentFleet ${op} → HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

/** One stored row by id, read through the operations API (null when absent). */
async function row(table: string, id: string): Promise<any> {
  const rows = await ops({ operation: "search_by_id", database: "flair", table, ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) ? (rows[0] ?? null) : null;
}

/** Rows of `table` whose `field` equals `value`, read through the operations API. */
async function rowsWhere(table: string, field: string, value: string): Promise<any[]> {
  const rows = await ops({ operation: "search_by_value", database: "flair", table, search_attribute: field, search_value: value, get_attributes: ["*"] });
  return Array.isArray(rows) ? rows : [];
}

const ctx = () => ({ flair: client, agentId: AGENT, heartbeat: () => {}, rememberTask: () => {} }) as any;

/** Runs one stdio tool handler as the agent; the result, asserted not to be an error. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ text: string; structured: any }> {
  const handler = STDIO_TOOL_HANDLERS[name];
  expect(handler, `stdio tool ${name}`).toBeDefined();
  const res: any = await handler(args, ctx());
  const text = (res?.content ?? []).map((c: any) => c.text).join("\n");
  expect(res?.isError === true, `${name}: ${text.slice(0, 400)}`).toBe(false);
  return { text, structured: res?.structuredContent };
}

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), "flair-agent-ops-"));
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({ cwd: appDir, harperBinDir: REPO_ROOT });
  assertOwnInstance(harper);

  keyDir = await mkdtemp(join(tmpdir(), "flair-agent-ops-keys-"));
  const kp = nacl.sign.keyPair();
  const keyPath = join(keyDir, `${AGENT}.key`);
  // A 32-byte key file is read as a raw Ed25519 seed.
  writeFileSync(keyPath, Buffer.from(kp.secretKey.slice(0, 32)));
  chmodSync(keyPath, 0o600);
  const reg = await fleet("register", { id: AGENT, publicKey: Buffer.from(kp.publicKey).toString("base64") });
  expect(reg.ok, JSON.stringify(reg).slice(0, 300)).toBe(true);
  client = new FlairClient({ agentId: AGENT, url: harper.httpURL, keyPath });
}, 300_000);

afterAll(async () => {
  try {
    if (harper) await stopHarper(harper);
  } finally {
    if (appDir) await rm(appDir, { recursive: true, force: true });
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS);

describe("an agent's MCP tool operations succeed under the agent account", () => {
  let memoryId = "";
  let skillId = "";

  test("the server start provisioned the agent account, and the agent's requests run under it", async () => {
    const users: any[] = await ops({ operation: "list_users" });
    const user = users.find((u) => u?.username === "flair-agent");
    expect(user?.active).toBe(true);
    expect(user?.role?.role ?? user?.role?.name).toBe("flair_agent");
    // A route that serves no GET answers the agent account's GET with the
    // role check's AccessViolation, which shows the request ran under that
    // account's role.
    await expect(client.request("GET", "/SemanticSearch")).rejects.toThrow(/403/);
  }, 60_000);

  test("memory_store stores a memory owned by the agent", async () => {
    const out = await tool("memory_store", { content: `agent account census memory ${sfx}`, type: "fact", durability: "standard" });
    memoryId = out.structured?.id ?? /id: ([^)\s]+)/.exec(out.text)?.[1] ?? "";
    expect(memoryId, out.text).not.toBe("");
    const stored = await row("Memory", memoryId);
    expect(stored?.agentId).toBe(AGENT);
  }, 60_000);

  test("memory_get reads it", async () => {
    const out = await tool("memory_get", { id: memoryId });
    expect(out.text).toContain(`agent account census memory ${sfx}`);
  }, 60_000);

  test("memory_search runs", async () => {
    await tool("memory_search", { query: "agent account census memory" });
  }, 60_000);

  test("bootstrap runs", async () => {
    await tool("bootstrap", { maxTokens: 500 });
  }, 60_000);

  test("record_usage records the use of a memory", async () => {
    await tool("record_usage", { memoryId });
  }, 60_000);

  test("relationship_store stores a relationship", async () => {
    await tool("relationship_store", { subject: `${AGENT}`, predicate: "works_on", object: `project-${sfx}` });
    const rows = await rowsWhere("Relationship", "subject", AGENT);
    expect(rows.some((r) => r.predicate === "works_on" && r.object === `project-${sfx}`), JSON.stringify(rows).slice(0, 300)).toBe(true);
  }, 60_000);

  test("skill_store stores a skill; skill_search and skill_get read it", async () => {
    const out = await tool("skill_store", { content: `census procedure ${sfx}`, trigger: "when checking the census", name: `census-${sfx}` });
    skillId = /id: ([^)\s]+)/.exec(out.text)?.[1] ?? "";
    expect(skillId, out.text).not.toBe("");
    expect((await row("Memory", skillId))?.agentId).toBe(AGENT);
    await tool("skill_search", { task: "checking the census" });
    const got = await tool("skill_get", { id: skillId });
    expect(got.text).toContain(`census procedure ${sfx}`);
  }, 60_000);

  test("flair_workspace_set stores the agent's workspace state", async () => {
    await tool("flair_workspace_set", { ref: `census-${sfx}`, phase: "testing", summary: "census run" });
    expect((await row("WorkspaceState", `${AGENT}:census-${sfx}`))?.agentId).toBe(AGENT);
  }, 60_000);

  test("flair_orgevent publishes an event", async () => {
    await tool("flair_orgevent", { kind: "status", summary: `census event ${sfx}` });
    const rows = await rowsWhere("OrgEvent", "authorId", AGENT);
    expect(rows.some((r) => r.summary === `census event ${sfx}`), JSON.stringify(rows).slice(0, 300)).toBe(true);
  }, 60_000);

  test("flair_catchup reads the agent's feed", async () => {
    await tool("flair_catchup", {});
  }, 60_000);

  test("the presence heartbeat stores the agent's presence, and the agent removes its own row", async () => {
    const posted: any = await client.request("POST", "/Presence", buildPresenceBody("coding", `census ${sfx}`));
    expect(posted).toMatchObject({ ok: true, agentId: AGENT });
    expect((await row("Presence", AGENT))?.agentId).toBe(AGENT);
    await client.request("DELETE", `/Presence/${encodeURIComponent(AGENT)}`);
    expect(await row("Presence", AGENT)).toBeNull();
  }, 60_000);
});
