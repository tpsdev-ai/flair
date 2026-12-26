/**
 * memory-update-sends-changes-3524.test.ts — flair#3524, real Harper: Flair's
 * own update tools do not undo a change that another client makes between the
 * tool's read of a memory and its write.
 *
 * Driven here: `memory.update()` of flair-client, the built-in `/mcp` tools
 * `memory_update`, `memory_basement` and `memory_restore`, and the request with
 * which openclaw-flair closes a superseded memory. The write is held at a pause
 * point of the server, after the tool's read and before the write reads the
 * stored row; the other client's change is stored meanwhile.
 *
 * An older approved memory archived and restored, and an older approved skill
 * refused the archive and updated, by the built-in tools:
 * legacy-approval-update-3584.test.ts.
 *
 * Build prerequisite: dist/resources/*.js (`bun run build`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { FlairClient, MEMORY_CHANGED_MESSAGE } from "../../packages/flair-client/src/client.js";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { provisionIdpIdentityMapping } from "../../src/lib/mcp-enable.ts";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");
const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const sfx = randomUUID().slice(0, 8);
const mkAgent = (name: string) => ({ id: `${name}-${sfx}`, keys: nacl.sign.keyPair() });
const owner = mkAgent("agent-a");
const other = mkAgent("agent-b");
const boss = mkAgent("agent-admin");
const SUB = `subject-${sfx}`;
const BOSS_SUB = `subject-admin-${sfx}`;
const HOST_SOURCE = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };

let harper: HarperInstance;
const dirs: string[] = [];
let pauseDir = "";
let client: FlairClient;
let bossClient: FlairClient;

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
const insert = (table: string, records: Record<string, unknown>[]) => op({ operation: "insert", database: "flair", table, records });
const change = (id: string, fields: Record<string, unknown>) => op({ operation: "update", database: "flair", table: "Memory", records: [{ id, ...fields }] });
const rows = (table: string, attribute: string, value: string): Promise<any[]> =>
  op({ operation: "search_by_value", database: "flair", table, search_attribute: attribute, search_value: value, get_attributes: ["*"] });
const stored = async (id: string): Promise<any> => (await rows("Memory", "id", id))[0];

/** One operation of the fixture's AgentFleet, in process. */
async function inProcess(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(operation), signal: AbortSignal.timeout(40_000),
  });
  return res.json();
}

/** One tools/call through the shipped mcpHandler as the owner, or the agent of `sub`, with a token of `clientId` when one is given. */
async function mcpTool(name: string, args: Record<string, unknown>, clientId?: string, sub = SUB): Promise<{ isError: boolean; answer: any }> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({
      op: "mcpRpc", sub, scope: "memory:write", clientId,
      rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    }),
    signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  const result = JSON.parse(text).value?.rpc?.result;
  expect(result, `${name}: no result: ${text.slice(0, 300)}`).toBeDefined();
  return { isError: result.isError, answer: result.structuredContent };
}

/** The server states that this 503 wrote nothing: the embedding model may still be loading. */
async function untilProviderAnswers<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let outcome: { value: T } | { error: unknown };
    try { outcome = { value: await call() }; } catch (error) { outcome = { error }; }
    const text = "error" in outcome ? String(outcome.error) : JSON.stringify(outcome.value) ?? "";
    if (attempt === 6 || !text.includes("memory_provider_timeout")) {
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    }
    await Bun.sleep(1_000);
  }
}

/** Store a memory of the owner, past every resource. */
let seq = 0;
async function seed(fields: Record<string, unknown> = {}): Promise<string> {
  const id = `mem-${sfx}-${++seq}`;
  await insert("Memory", [{
    id, agentId: owner.id, content: `the first text of ${id}`, summary: "a summary", tags: ["note"], metadata: JSON.stringify({ kept: 1 }), usageCount: 1,
    durability: "persistent", visibility: "shared", archived: false, createdAt: SEEDED_AT, updatedAt: SEEDED_AT, instanceToken: randomUUID(),
    embedding: Array(768).fill(0.01), embeddingModel: getModelId(), ...fields,
  }]);
  return id;
}

const marker = (kind: string, point: string) => join(pauseDir, `${kind}.${point}`);
/**
 * Hold the write of `run` at the one of `points` that it reaches, store
 * `meanwhile`, and let it finish. `points` names one for a PATCH and one for a
 * PUT, so the hold does not depend on the verb. The default points come before
 * the server reads the stored row.
 */
async function withChange<T>(run: () => Promise<T>, meanwhile: () => Promise<unknown>, points = ["memory-patch-entry", "memory-put-pre"]): Promise<T> {
  for (const point of points) {
    for (const kind of ["claimed", "paused", "go", "released"]) rmSync(marker(kind, point), { force: true });
    writeFileSync(marker("arm", point), "");
  }
  const pending = run().then((value) => ({ value }), (error) => ({ error }));
  try {
    for (const deadline = Date.now() + 15_000; !points.some((point) => existsSync(marker("paused", point)));) {
      if (Date.now() > deadline) throw new Error(`the write never paused at ${points.join(" or ")}`);
      await Bun.sleep(20);
    }
    await meanwhile();
  } finally {
    for (const point of points) {
      rmSync(marker("arm", point), { force: true });
      writeFileSync(marker("go", point), "");
    }
  }
  const outcome = await pending;
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  const temp = async (name: string) => { const dir = await mkdtemp(join(tmpdir(), `flair-3524-${name}-`)); dirs.push(dir); return dir; };
  const appDir = await temp("app");
  pauseDir = await temp("pause");
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({
    cwd: appDir, harperBinDir: process.env.FLAIR_TEST_HARPER_BIN_DIR ?? REPO_ROOT,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    if (url.hostname !== "127.0.0.1" || PROTECTED_PORTS.has(url.port)) throw new Error(`refusing ${url.href}: not this file's own Harper`);
  }
  await insert("Agent", [owner, other, boss].map((a) => ({
    id: a.id, name: a.id, kind: "agent", role: a === boss ? "admin" : "agent", status: "active", publicKey: Buffer.from(a.keys.publicKey).toString("base64"), createdAt: SEEDED_AT,
  })));
  const keys = await temp("keys");
  const clientOf = (agent: typeof owner) => {
    const keyPath = join(keys, `${agent.id}.key`);
    writeFileSync(keyPath, Buffer.from(agent.keys.secretKey.slice(0, 32)));
    chmodSync(keyPath, 0o600);
    return new FlairClient({ agentId: agent.id, url: harper.httpURL, keyPath, timeoutMs: 40_000 });
  };
  [client, bossClient] = [clientOf(owner), clientOf(boss)];
  for (const [principal, idpSubject] of [[owner.id, SUB], [boss.id, BOSS_SUB]]) {
    await provisionIdpIdentityMapping({
      opsPortOrUrl: Number(new URL(harper.opsURL).port), adminUser: harper.admin.username, adminPass: harper.admin.password,
      principal, principalKind: "agent", idpProvider: "github", idpSubject,
    });
  }
  // The embedding model is loaded before a write is held.
  await untilProviderAnswers(() => client.memory.write("a first memory", { id: `mem-${sfx}-0` }));
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  const dataDir = harper?.installDir;
  if (harper) await stopHarper(harper);
  for (const dir of [dataDir, ...dirs]) if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}, HARPER_STOP_BUDGET_MS);

/** The five fields another client changes while the tool's write is held. */
const THEIRS = { visibility: "private", tags: ["theirs"], archived: true, archivedAt: "2026-02-01T00:00:00.000Z", metadata: JSON.stringify({ theirs: 2 }), usageCount: 9 };

const updates = {
  "flair-client update()": (id: string, content: string) => client.memory.update(id, content),
  "built-in memory_update": async (id: string, content: string) => {
    const { isError, answer } = await mcpTool("memory_update", { id, content });
    if (isError) throw Object.assign(new Error(JSON.stringify(answer)), { status: answer.status });
    return answer;
  },
} as const;
const failure = (run: Promise<unknown>) => run.then(() => { throw new Error("the write was not refused"); }, (err: any) => err);

for (const [name, update] of Object.entries(updates)) describe(name, () => {
  test("a visibility, tags, archive state, metadata and usage count that another client stores after the read all stay; the text and its vector are new", async () => {
    const id = await seed();
    const answer = await withChange(() => update(id, "the second text"), () => change(id, THEIRS));
    const after = await stored(id);
    expect(after).toMatchObject({ ...THEIRS, content: "the second text", summary: "a summary", agentId: owner.id, createdAt: SEEDED_AT, embeddingModel: getModelId() });
    expect(after.embedding).not.toEqual(Array(768).fill(0.01));
    expect(after.updatedAt > SEEDED_AT).toBeTrue();
    expect(answer).toMatchObject({ id, written: true });
    // It was not read back, so the answer does not name one.
    expect(answer).not.toHaveProperty("visibility");
  }, 60_000);

  test("a skill that another client makes private after the read: the new version is private too", async () => {
    const id = `skill-${sfx}-${++seq}`;
    await untilProviderAnswers(() => client.request("PUT", `/Memory/${id}`, { id, agentId: owner.id, content: "the first text", trigger: "when it applies", tags: ["skill"], durability: "persistent" }));
    expect((await stored(id)).visibility).toBe("shared");
    const answer = await withChange(() => update(id, "the second text"), () => change(id, { visibility: "private" }));
    expect(answer.id).not.toBe(id);
    expect(await stored(answer.id)).toMatchObject({ content: "the second text", tags: ["skill"], trigger: "when it applies", supersedes: id, visibility: "private" });
    expect(await stored(id)).toMatchObject({ content: "the first text", visibility: "private", validTo: expect.any(String) });
  }, 60_000);

  test("a memory whose text changes while the update commits keeps that text; the 409 says to read it again", async () => {
    const id = await seed();
    const err = await failure(withChange(() => update(id, "the second text"), () => change(id, { content: "their text" }), ["memory-patch", "memory-put"]));
    expect(err.status).toBe(409);
    expect(err.message).toContain("stored_row_changed");
    expect(err.message).toContain(MEMORY_CHANGED_MESSAGE);
    expect((await stored(id)).content).toBe("their text");
  }, 60_000);

  test("a missing memory and another agent's private one answer 404, and another agent's shared one 403; nothing is written", async () => {
    for (const [fields, status] of [[null, 404], [{ agentId: other.id, visibility: "private" }, 404], [{ agentId: other.id }, 403]] as const) {
      const id = fields ? await seed(fields) : `missing-${sfx}`;
      expect((await failure(update(id, "the second text"))).status, JSON.stringify(fields)).toBe(status);
      if (fields) expect((await stored(id)).content).toBe(`the first text of ${id}`);
      else expect(await stored(id)).toBeUndefined();
    }
  }, 60_000);
});

describe("flair-client update() with options", () => {
  test("metadata is merged into the value read, and the other fields stay as another client stores them", async () => {
    const id = await seed();
    await withChange(() => client.memory.update(id, "the second text", { metadata: { added: 3 } }), () => change(id, { visibility: "private", tags: ["theirs"] }));
    const after = await stored(id);
    expect(after).toMatchObject({ content: "the second text", visibility: "private", tags: ["theirs"] });
    expect(JSON.parse(after.metadata)).toEqual({ kept: 1, added: 3 });
  }, 60_000);

  test("a host source is stored with the new text, and a memory made private after the read stays private", async () => {
    const id = await seed();
    await withChange(() => client.memory.update(id, "the second text", { hostSource: HOST_SOURCE, hostSourceScope: "record" }), () => change(id, { visibility: "private" }));
    expect(await stored(id)).toMatchObject({ content: "the second text", visibility: "private" });
    expect((await rows("MemoryHostSource", "memoryId", id)).map((row) => JSON.parse(row.hostSource))).toEqual([expect.objectContaining(HOST_SOURCE)]);
  }, 60_000);

  test("a private memory that supersedes another agent's shared one stays private, whether an update of it is stored or refused", async () => {
    await insert("MemoryGrant", [{ id: `grant-${sfx}`, ownerId: other.id, granteeId: owner.id, scope: "write", createdAt: SEEDED_AT }]);
    const id = await seed({ visibility: "private", supersedes: await seed({ agentId: other.id }) });
    await client.memory.update(id, "the second text");
    expect(await stored(id)).toMatchObject({ content: "the second text", visibility: "private" });
    expect((await failure(client.memory.update(id, "the third text", { hostSource: HOST_SOURCE }))).status).toBe(403);
    expect(await stored(id)).toMatchObject({ content: "the second text", visibility: "private" });
  }, 60_000);
});

describe("archive and restore", () => {
  test("built-in memory_basement and memory_restore change the archive state and nothing else", async () => {
    const id = await seed();
    const { updatedAt: _u, archived: _a, version: _v, provenance: _p, ...before } = await stored(id);
    expect(await mcpTool("memory_basement", { id })).toMatchObject({ isError: false, answer: { id, written: true } });
    expect(await stored(id)).toMatchObject({ ...before, archived: true, archivedBy: owner.id, archivedAt: expect.any(String) });
    expect(await mcpTool("memory_restore", { id })).toMatchObject({ isError: false, answer: { id, written: true } });
    const after = await stored(id);
    expect(after).toMatchObject({ ...before, archived: false });
    expect([after.archivedAt ?? null, after.archivedBy ?? null]).toEqual([null, null]);
  }, 60_000);

  const claimedClient = async (id: string) => JSON.parse((await stored(id)).provenance).claimed.client;

  test("the provenance names the client of the token after memory_basement and after memory_restore, and none when the token has none", async () => {
    const id = await seed();
    for (const name of ["memory_basement", "memory_restore"]) {
      expect(await mcpTool(name, { id }, `client-of-${name}`)).toMatchObject({ isError: false, answer: { id, written: true } });
      expect(await claimedClient(id)).toBe(`client-of-${name}`);
    }
    expect(await mcpTool("memory_basement", { id })).toMatchObject({ isError: false });
    expect(await claimedClient(id)).toBeUndefined();
  }, 60_000);

  test("POST /MemoryArchive records the claimedClient of its body for an ordinary memory and for the new version of a skill, and none without it", async () => {
    const id = await seed();
    const skill = `skill-${sfx}-${++seq}`;
    await untilProviderAnswers(() => client.request("PUT", `/Memory/${skill}`, { id: skill, agentId: owner.id, content: "the first text", trigger: "when it applies", tags: ["skill"], durability: "persistent" }));
    const archive = (body: Record<string, unknown>) => client.request<any>("POST", "/MemoryArchive", body);
    for (const [body, name] of [[{ claimedClient: "client-a" }, "client-a"], [{}, undefined]] as const) {
      for (const action of ["basement", "restore"]) {
        await archive({ id, action, ...body });
        expect(await claimedClient(id)).toBe(name);
      }
    }
    const next = await archive({ id: skill, action: "restore", claimedClient: "client-a" });
    expect(await stored(next.id)).toMatchObject({ supersedes: skill, content: "the first text", archived: false });
    expect(await claimedClient(next.id)).toBe("client-a");
    expect(await claimedClient((await archive({ id: next.id, action: "restore" })).id)).toBeUndefined();
  }, 60_000);

  for (const name of ["memory_basement", "memory_restore"]) test(`built-in ${name}: a missing memory and another agent's private one answer 404, and another agent's shared one 403`, async () => {
    for (const [fields, status] of [[null, 404], [{ agentId: other.id, visibility: "private" }, 404], [{ agentId: other.id }, 403]] as const) {
      const id = fields ? await seed({ ...fields, archived: name === "memory_restore" }) : `missing-${sfx}`;
      const before = await stored(id);
      const { isError, answer } = await mcpTool(name, { id });
      expect({ isError, status: answer.status }, JSON.stringify(fields)).toEqual({ isError: true, status });
      if (status === 404) expect(answer).toEqual({ error: "memory not found", status: 404 });
      expect(await stored(id)).toEqual(before);
    }
  }, 60_000);

  test("the request with which openclaw-flair closes a superseded memory archives it and keeps what another client stores after the read", async () => {
    const id = await seed();
    const theirs = { visibility: "private", tags: ["theirs"], metadata: JSON.stringify({ theirs: 2 }), usageCount: 9 };
    await withChange(() => client.request("PATCH", `/Memory/${id}`, { archived: true, archivedAt: SEEDED_AT, updatedAt: SEEDED_AT }), () => change(id, theirs));
    expect(await stored(id)).toMatchObject({ ...theirs, content: `the first text of ${id}`, archived: true, archivedAt: expect.any(String) });
  }, 60_000);
});

describe("a memory that is deleted between the read and the write", () => {
  const drop = (id: string) => op({ operation: "delete", database: "flair", table: "Memory", ids: [id] });

  for (const caller of ["its owner", "an administrator"]) {
    const by = () => (caller === "its owner" ? client : bossClient);

    test(`flair-client update() by ${caller} answers 404 and stores nothing`, async () => {
      const id = await seed();
      expect((await failure(withChange(() => by().memory.update(id, "the second text"), () => drop(id)))).status).toBe(404);
      expect(await stored(id)).toBeUndefined();
    }, 60_000);

    test(`built-in memory_update by ${caller} answers "memory not found" and stores nothing`, async () => {
      const id = await seed();
      const answer = await withChange(() => mcpTool("memory_update", { id, content: "the second text" }, undefined, caller === "its owner" ? SUB : BOSS_SUB), () => drop(id));
      expect(answer).toEqual({ isError: true, answer: { error: "memory not found", status: 404 } });
      expect(await stored(id)).toBeUndefined();
    }, 60_000);

    test(`the request with which openclaw-flair closes a superseded memory, by ${caller}, answers 404 and stores nothing`, async () => {
      const id = await seed();
      const close = () => by().request("PATCH", `/Memory/${id}`, { archived: true, archivedAt: SEEDED_AT, updatedAt: SEEDED_AT });
      expect((await failure(withChange(close, () => drop(id)))).status).toBe(404);
      expect(await stored(id)).toBeUndefined();
    }, 60_000);
  }

  test("an administrator's PATCH of a memory that is not stored creates it only when the body names its agentId", async () => {
    const id = `mem-${sfx}-${++seq}`;
    for (const agentId of [undefined, null, "", " "]) {
      expect((await failure(bossClient.request("PATCH", `/Memory/${id}`, { content: "a text", agentId }))).status, String(agentId)).toBe(404);
      expect(await stored(id)).toBeUndefined();
    }
    await bossClient.request("PATCH", `/Memory/${id}`, { content: "a text", agentId: owner.id });
    expect(await stored(id)).toMatchObject({ id, agentId: owner.id, content: "a text" });
  }, 60_000);

  test("a trusted internal PATCH of a memory that is not stored creates it only when the stored copy of the body names its agentId", async () => {
    for (const as of ["inherited", "non-enumerable", "own"]) {
      const id = `mem-${sfx}-${++seq}`;
      const answer = await inProcess({ op: "patchMemoryNamingOwner", id, as, agentId: owner.id, content: "a text" });
      if (as === "own") expect(await stored(id), JSON.stringify(answer)).toMatchObject({ id, agentId: owner.id, content: "a text" });
      else expect([answer.statusCode, await stored(id)], as).toEqual([404, undefined]);
    }
  }, 60_000);
});
