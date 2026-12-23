/**
 * The stdio MCP tools' core operations succeed for a non-admin agent under the
 * agent account that successful provisioning creates (the `flair-agent` user
 * with the `flair_agent` role, src/lib/flair-agent-role.ts): 17 of them succeed,
 * and soul_set is refused as an operator-only write.
 *
 * One real Harper (the inproc-app fixture, Flair loaded as a sub-component).
 * A non-admin agent registered with a real Ed25519 key drives the shipped
 * stdio tool handlers (packages/flair-mcp/src/adapter-tools.ts) over the real
 * FlairClient, plus the presence heartbeat the MCP server sends
 * (packages/flair-mcp/src/presence.ts) and the agent's removal of its own
 * presence row. Writes are read back through the operations API, except the
 * catchup ack, which a following tool call reads. A grant change
 * that refuses one of these operations to the agent account fails here.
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

const ctx = () => ({ flair: client, agentId: AGENT, presencePoster: client, heartbeat: () => {}, rememberTask: () => {} }) as any;

/** Runs one stdio tool handler as the agent; the result, asserted not to be an error. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ text: string; structured: any }> {
  const handler = STDIO_TOOL_HANDLERS[name];
  expect(handler, `stdio tool ${name}`).toBeDefined();
  const res: any = await handler(args, ctx());
  const text = (res?.content ?? []).map((c: any) => c.text).join("\n");
  expect(res?.isError === true, `${name}: ${text.slice(0, 400)}`).toBe(false);
  return { text, structured: res?.structuredContent };
}

/**
 * The stdio handlers this census drives. The guard below compares it to
 * Object.keys(STDIO_TOOL_HANDLERS), so a handler added without a case fails.
 */
const DRIVEN_HANDLERS = new Set([
  "bootstrap",
  "flair_catchup",
  "flair_orgevent",
  "flair_workspace_set",
  "memory_delete",
  "memory_get",
  "memory_search",
  "memory_store",
  "memory_update",
  "presence_set",
  "record_usage",
  "relationship_store",
  "skill_get",
  "skill_search",
  "skill_store",
  "soul_get",
  "soul_set",
  "team_directory",
]);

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

describe("the stdio MCP tools' operations run under the agent account (17 succeed, soul_set refused as an operator-only write)", () => {
  let memoryId = "";
  let skillId = "";

  test("the census drives every stdio MCP handler", () => {
    const missing = Object.keys(STDIO_TOOL_HANDLERS).filter((name) => !DRIVEN_HANDLERS.has(name));
    expect(missing, `handlers with no census case: ${missing.join(", ")}`).toEqual([]);
  });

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

  test("memory_update replaces a memory's content, and the change is read back", async () => {
    const stored = await tool("memory_store", { content: `census update before ${sfx}`, type: "fact", durability: "standard" });
    const id = stored.structured?.id ?? /id: ([^)\s]+)/.exec(stored.text)?.[1] ?? "";
    expect(id, stored.text).not.toBe("");
    await tool("memory_update", { id, content: `census update after ${sfx}` });
    expect((await row("Memory", id))?.content).toBe(`census update after ${sfx}`);
  }, 60_000);

  test("memory_delete removes the row", async () => {
    const stored = await tool("memory_store", { content: `census delete ${sfx}`, type: "fact", durability: "standard" });
    const id = stored.structured?.id ?? /id: ([^)\s]+)/.exec(stored.text)?.[1] ?? "";
    expect(id, stored.text).not.toBe("");
    await tool("memory_delete", { id });
    expect(await row("Memory", id)).toBeNull();
  }, 60_000);

  test("soul_get reads an entry the operator seeded", async () => {
    const key = `census-${sfx}`;
    const soulId = `${AGENT}:${key}`;
    const seeded = await fetch(`${harper.httpURL}/Soul/${encodeURIComponent(soulId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ id: soulId, agentId: AGENT, key, value: "census soul", createdAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(30_000),
    });
    expect([200, 201, 204], `soul seed: ${seeded.status} ${(await seeded.text()).slice(0, 300)}`).toContain(seeded.status);
    const out = await tool("soul_get", { key });
    expect(out.text).toBe("census soul");
  }, 60_000);

  test("soul_set is refused: a soul write needs an operator credential", async () => {
    const handler = STDIO_TOOL_HANDLERS.soul_set;
    expect(handler, "stdio tool soul_set").toBeDefined();
    const res: any = await handler({ key: `census-refused-${sfx}`, value: "nope" }, ctx());
    expect(res?.isError).toBe(true);
    const text = (res?.content ?? []).map((c: any) => c.text).join("\n");
    expect(text, text.slice(0, 400)).toMatch(/auth_error|forbidden|operator|credential/i);
  }, 60_000);

  test("team_directory lists the agent's published contact", async () => {
    const email = `agent-a-${sfx}@example.test`;
    await ops({
      operation: "insert", database: "flair", table: "Integration",
      records: [{ id: `census-contact-${sfx}`, agentId: AGENT, platform: "tps-mail", email, createdAt: new Date().toISOString(), directoryPublishedAt: new Date().toISOString() }],
    });
    const out = await tool("team_directory", { id: AGENT });
    expect(out.text).toContain(email);
  }, 60_000);

  test("memory_search returns the seeded memory by its content", async () => {
    const out = await tool("memory_search", { query: "agent account census memory" });
    expect(out.text).toContain(`agent account census memory ${sfx}`);
    expect(out.text).toContain(memoryId);
  }, 60_000);

  test("bootstrap includes the seeded memory", async () => {
    const out = await tool("bootstrap", { maxTokens: 500 });
    expect(out.text).toContain(`agent account census memory ${sfx}`);
  }, 60_000);

  test("record_usage records the use of a memory", async () => {
    await tool("record_usage", { memoryId });
    const usage = await rowsWhere("MemoryUsage", "memoryId", memoryId);
    expect(usage.length, JSON.stringify(usage).slice(0, 300)).toBeGreaterThan(0);
    expect((await row("Memory", memoryId))?.usageCount).toBeGreaterThanOrEqual(1);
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
    const found = await tool("skill_search", { task: "checking the census" });
    expect(found.text).toContain(`census-${sfx}`);
    const got = await tool("skill_get", { id: skillId });
    expect(got.text).toContain(`census procedure ${sfx}`);
  }, 60_000);

  test("flair_workspace_set stores the agent's workspace state", async () => {
    await tool("flair_workspace_set", { ref: `census-${sfx}`, phase: "testing", summary: "census run" });
    expect((await row("WorkspaceState", `${AGENT}:census-${sfx}`))?.agentId).toBe(AGENT);
  }, 60_000);

  test("flair_workspace_set: a second call for a ref replaces the whole stored state (flair#3555)", async () => {
    // The last three have a dot that a path does not cut at.
    for (const ref of [`feat/again-${sfx}`, `feat/a b#c?d%e*f-${sfx}`, `v1.2.3-${sfx}`, `a.${sfx}.json`, `config-${sfx}.JSON`]) {
      await tool("flair_workspace_set", { ref, label: "first label", task: "first-task", phase: "design", summary: "first" });
      expect(await row("WorkspaceState", `${AGENT}:${ref}`), ref).toMatchObject({ label: "first label", taskId: "first-task", phase: "design", summary: "first" });
      await tool("flair_workspace_set", { ref, summary: "second" });
      const stored = (await rowsWhere("WorkspaceState", "agentId", AGENT)).filter((r) => r.ref === ref);
      expect(stored.map((r) => [r.id, r.agentId, r.provider, r.summary]), ref).toEqual([[`${AGENT}:${ref}`, AGENT, "mcp", "second"]]);
      for (const field of ["label", "taskId", "phase"]) expect(stored[0][field] ?? null, `${ref}: ${field}`).toBeNull();
    }
  }, 60_000);

  test("flair_workspace_set: a ref whose id a path would cut keeps its own row (flair#3555)", async () => {
    const handler = STDIO_TOOL_HANDLERS.flair_workspace_set;
    const role = (await row("Agent", AGENT))?.role ?? null;
    const setRole = (value: unknown) => ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: AGENT, role: value }] });
    try {
      for (const as of ["agent", "admin"]) {
        if (as === "admin") await setRole("admin");
        const base = `cut-${as}-${sfx}`;
        await tool("flair_workspace_set", { ref: base, summary: "plain" });
        for (const ref of [`${base}.json`, `${base}.summary`, `${base}.toString`]) {
          await tool("flair_workspace_set", { ref, summary: "first" });
          const again: any = await handler({ ref, summary: "second" }, ctx());
          expect(again?.isError, ref).toBe(true);
          expect(again.content[0].text, ref).toMatch(/409/);
          expect(await row("WorkspaceState", `${AGENT}:${ref}`), ref).toMatchObject({ agentId: AGENT, ref, summary: "first" });
        }
        expect(await row("WorkspaceState", `${AGENT}:${base}`), base).toMatchObject({ ref: base, summary: "plain" });
      }
    } finally {
      await setRole(role);
    }
  }, 60_000);

  test("flair_workspace_set cannot write another agent's state (flair#3555)", async () => {
    const other = `agent-b-${sfx}`;
    const ref = `owned-${sfx}`;
    const now = new Date().toISOString();
    const seed = (id: string) => ({ id, agentId: other, ref, provider: "seed", summary: "other's", timestamp: now, createdAt: now });
    // The other agent's own row, and a row it owns under an id this agent's tool addresses.
    const ids = [`${other}:${ref}`, `${AGENT}:held-${sfx}`];
    await ops({ operation: "insert", database: "flair", table: "WorkspaceState", records: ids.map(seed) });
    const before = await Promise.all(ids.map((id) => row("WorkspaceState", id)));
    expect(before.map((r) => r?.agentId)).toEqual([other, other]);

    // Arguments naming the other agent are ignored: the call writes this agent's row.
    await tool("flair_workspace_set", { ref, summary: "mine", agentId: other, id: ids[0] });
    expect(await row("WorkspaceState", `${AGENT}:${ref}`)).toMatchObject({ agentId: AGENT, summary: "mine" });

    // The server refuses the other agent's row, and an agent id that is not the signer's.
    const handler = STDIO_TOOL_HANDLERS.flair_workspace_set;
    for (const [args, asAgent] of [[{ ref: `held-${sfx}`, summary: "taken" }, AGENT], [{ ref, summary: "taken" }, other], [{ ref: `new-${sfx}`, summary: "taken" }, other]] as const) {
      const res: any = await handler(args, { ...ctx(), agentId: asAgent });
      expect(res?.isError, `${asAgent} ${args.ref}`).toBe(true);
      expect(res.content[0].text, `${asAgent} ${args.ref}`).toMatch(/forbidden/);
    }
    expect(await Promise.all(ids.map((id) => row("WorkspaceState", id)))).toEqual(before);
    expect(await row("WorkspaceState", `${other}:new-${sfx}`)).toBeNull();
  }, 60_000);

  test("flair_orgevent publishes an event", async () => {
    await tool("flair_orgevent", { kind: "status", summary: `census event ${sfx}` });
    const rows = await rowsWhere("OrgEvent", "authorId", AGENT);
    expect(rows.some((r) => r.summary === `census event ${sfx}`), JSON.stringify(rows).slice(0, 300)).toBe(true);
  }, 60_000);

  test("flair_catchup reads the agent's feed and advances its watermark with an ack", async () => {
    const first = await tool("flair_catchup", {});
    const position = first.structured?.nextAfter ?? first.structured?.events?.[0]?.position;
    expect(typeof position, first.text).toBe("string");
    expect(position.length).toBeGreaterThan(0);
    const acked = await tool("flair_catchup", { ack: position });
    expect(acked.structured?.acked).toBe(position);
    // The ack advanced the watermark, so the next read starts there.
    const after = await tool("flair_catchup", {});
    expect(after.structured?.events ?? []).toEqual([]);
  }, 60_000);

  test("presence_set stores the calling agent's waiting activity", async () => {
    const task = `census wait ${sfx}`;
    await tool("presence_set", { activity: "waiting", task });
    const stored = await row("Presence", AGENT);
    expect(stored?.agentId).toBe(AGENT);
    expect(stored?.activity).toBe("waiting");
    expect(stored?.currentTask).toBe(task);
  }, 60_000);

  test("the presence heartbeat stores the agent's presence, and the agent removes its own row", async () => {
    const posted: any = await client.request("POST", "/Presence", buildPresenceBody("coding", `census ${sfx}`));
    expect(posted).toMatchObject({ ok: true, agentId: AGENT });
    expect((await row("Presence", AGENT))?.agentId).toBe(AGENT);
    await client.request("DELETE", `/Presence/${encodeURIComponent(AGENT)}`);
    expect(await row("Presence", AGENT)).toBeNull();
  }, 60_000);
});
