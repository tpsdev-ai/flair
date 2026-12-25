/**
 * update-sends-changes-3524.test.ts — memory.update() sends only the fields the
 * caller names (flair#3524), and what it sends to a server that does not say in
 * `/Health` that its PATCH does what an update needs.
 *
 * The cases about an in-place request compare its whole body. The real-Harper counterpart is
 * test/integration/memory-update-sends-changes-3524.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FlairClient, MEMORY_CHANGED_MESSAGE } from "../src/client.js";

const PATCHES = { ok: true, version: "0.64.0", capabilities: ["memory-patch-content-safety"] };
const CLIENT_ENV = ["FLAIR_URL", "FLAIR_AGENT_ID", "FLAIR_CLIENT", "FLAIR_ADMIN_USER", "FLAIR_ADMIN_PASSWORD"];
const HOST_SOURCE = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1" };
const NOW = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);

/** The row a read returns: every kind of field that an update does not own. */
const ROW = {
  id: "mem-1", agentId: "agent-a", content: "old text", summary: "a summary", type: "session", durability: "standard", tags: ["note"],
  visibility: "private", archived: false, usageCount: 3, metadata: JSON.stringify({ kept: 1 }), version: 7, provenance: "{}",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
  embedding: [0.1, 0.2], embeddingModel: "test-model", deduped: true, _safetyFlags: ["old-flag"],
};
const { embedding: _e, embeddingModel: _m, deduped: _d, _safetyFlags: _s, updatedAt: _u, ...SENT_WITH_PUT } = ROW;
const { visibility: _v, ...WITHOUT_VISIBILITY } = SENT_WITH_PUT;

const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let sent: Array<{ method: string; path: string; body?: any }> = [];
let row: Record<string, unknown>;
/** What `/Health` does, one entry for each question; the last one stays. An Error is a request without an answer. */
let health: unknown[];
/** What a write answers; an Error is a request without an answer. */
let answer: () => Response | Error;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  for (const key of CLIENT_ENV) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  sent = [];
  row = { ...ROW };
  health = [PATCHES];
  answer = () => new Response(null, { status: 204 });
  globalThis.fetch = (async (input: any, init?: any) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    sent.push({ method, path, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    let reply: unknown = method === "GET" ? row : answer();
    if (path === "/Health") reply = health.length > 1 ? health.shift() : health[0];
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply.clone() : json(reply);
  }) as any;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of CLIENT_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const client = (claimedClient?: string) => new FlairClient({ agentId: "agent-a", url: "http://flair.invalid", claimedClient });
const writes = () => sent.filter((request) => request.method !== "GET");
const questions = () => sent.filter((request) => request.path === "/Health").length;

describe("a server that says its PATCH does what an update needs", () => {
  test("the PATCH carries the new text and nothing that was only read", async () => {
    await client().memory.update("mem-1", "new text");
    expect(sent).toEqual([
      { method: "GET", path: "/Memory/mem-1" },
      { method: "GET", path: "/Health" },
      { method: "PATCH", path: "/Memory/mem-1", body: { content: "new text" } },
    ]);
  });

  test("metadata, usedMemoryIds and claimedClient go along when the caller gives them; metadata is merged into the stored value", async () => {
    await client("a-client").memory.update("mem-1", "new text", { metadata: { added: 2 }, usedMemoryIds: ["mem-2"] });
    const body = writes()[0].body;
    expect({ ...body, metadata: JSON.parse(body.metadata) }).toEqual({
      content: "new text", metadata: { kept: 1, added: 2 }, usedMemoryIds: ["mem-2"], claimedClient: "a-client",
    });
    await client().memory.update("mem-1", "new text", { usedMemoryIds: [] });
    expect(writes()[1].body).toEqual({ content: "new text" });
  });

  test("the result is the row as read with the new text, without the visibility and the time of the row that was read", async () => {
    expect(await client().memory.update("mem-1", "new text")).toEqual({ ...WITHOUT_VISIBILITY, content: "new text", written: true } as any);
  });

  test("after a redaction the result carries the stored text and the count", async () => {
    answer = () => json({ id: "mem-1", written: true, redactedValues: 1, stored: { content: "stored text", summary: "a summary" } });
    expect(await client().memory.update("mem-1", "new text")).toEqual({ ...WITHOUT_VISIBILITY, content: "stored text", written: true, redactedValues: 1 } as any);
  });

  test("a skill goes as a PUT of the row as read, without its visibility", async () => {
    row.tags = ["note", "skill"];
    answer = () => json({ id: "mem-9", written: true });
    const result = await client().memory.update("mem-1", "new text");
    expect(writes()).toEqual([{ method: "PUT", path: "/Memory/mem-1", body: { ...WITHOUT_VISIBILITY, tags: ["note", "skill"], content: "new text", updatedAt: NOW } }]);
    expect(result.id).toBe("mem-9");
    expect(result).not.toHaveProperty("visibility");
  });

  for (const pointer of [{ hostSource: HOST_SOURCE }, { hostSourceScope: "record" as const }]) test(`an update with ${Object.keys(pointer)[0]} goes as a PUT that carries it, without the visibility`, async () => {
    await client().memory.update("mem-1", "new text", pointer);
    expect(writes()).toEqual([{ method: "PUT", path: "/Memory/mem-1", body: { ...WITHOUT_VISIBILITY, content: "new text", updatedAt: NOW, ...pointer } }]);
  });

  test("a memory that supersedes another: the PATCH and its result name no visibility, the PUT with a host source does, and that of a skill does not", async () => {
    row.supersedes = "mem-0";
    expect(await client().memory.update("mem-1", "new text")).not.toHaveProperty("visibility");
    await client().memory.update("mem-1", "new text", { hostSource: HOST_SOURCE });
    row.tags = ["skill"];
    await client().memory.update("mem-1", "new text");
    expect(writes().map((request) => request.body)).toEqual([
      { content: "new text" },
      { ...SENT_WITH_PUT, supersedes: "mem-0", content: "new text", updatedAt: NOW, hostSource: HOST_SOURCE },
      { ...WITHOUT_VISIBILITY, supersedes: "mem-0", tags: ["skill"], content: "new text", updatedAt: NOW },
    ]);
  });

  test("preserveHistory asks nothing and writes a new row, without the flags of the old one", async () => {
    const result = await client().memory.update("mem-1", "new text", { preserveHistory: true });
    expect(sent.map(({ method, path }) => [method, path])).toEqual([["GET", "/Memory/mem-1"], ["PUT", `/Memory/${result.id}`]]);
    expect(writes()[0].body).toMatchObject({ content: "new text", supersedes: "mem-1", visibility: "private" });
    expect(writes()[0].body).not.toHaveProperty("_safetyFlags");
  });
});

describe("what another server gets", () => {
  const release = (version: unknown, capabilities?: unknown) => ({ ok: true, version, ...(capabilities === undefined ? {} : { capabilities }) });
  const keepsVisibility: Array<[string, unknown]> = [
    ["0.57.0", release("0.57.0")],
    ["0.64.0 with other capabilities", release("0.64.0", ["something-else"])],
    ["1.0.0", release("1.0.0")],
    ["0.64.0 with capabilities that are no list", release("0.64.0", "memory-patch-content-safety")],
  ];
  for (const [name, body] of keepsVisibility) test(`${name}: a PUT of the row as read, without its visibility`, async () => {
    health = [body];
    const result = await client().memory.update("mem-1", "new text");
    expect(writes()).toEqual([{ method: "PUT", path: "/Memory/mem-1", body: { ...WITHOUT_VISIBILITY, content: "new text", updatedAt: NOW } }]);
    expect(result).not.toHaveProperty("visibility");
    expect(result).toMatchObject({ id: "mem-1", content: "new text", updatedAt: NOW });
  });

  test("0.64.0: the PUT of a memory that supersedes another names its visibility, that of a skill does not", async () => {
    health = [release("0.64.0")];
    row.supersedes = "mem-0";
    await client().memory.update("mem-1", "new text");
    row.tags = ["skill"];
    await client().memory.update("mem-1", "new text");
    expect(writes().map((request) => request.body)).toEqual([
      { ...SENT_WITH_PUT, supersedes: "mem-0", content: "new text", updatedAt: NOW },
      { ...WITHOUT_VISIBILITY, supersedes: "mem-0", tags: ["skill"], content: "new text", updatedAt: NOW },
    ]);
  });

  const unknown: Array<[string, unknown]> = [
    ["0.56.9", release("0.56.9")],
    ["a dev version", release("dev")],
    ["a pre-release", release("0.64.0-rc.1")],
    ["a version with a prefix", release("v0.64.0")],
    ["a version that is a number", release(64)],
    ["a version in a list", release(["0.64.0"])],
    ["no version", { ok: true }],
    ["null", null],
    ["a text", "ok"],
    ["an answer that is not JSON", new Response("<html>", { status: 200 })],
    ["an empty answer", new Response("", { status: 200 })],
    ["503 with a body that names the capability", json(PATCHES, 503)],
    ["404", json({ error: "not found" }, 404)],
    ["no answer", new TypeError("fetch failed")],
  ];
  for (const [name, body] of unknown) test(`${name}: the PUT of the row as read, with its visibility`, async () => {
    health = [body];
    const result = await client().memory.update("mem-1", "new text");
    expect(writes()).toEqual([{ method: "PUT", path: "/Memory/mem-1", body: { ...SENT_WITH_PUT, content: "new text", updatedAt: NOW } }]);
    expect(result).toMatchObject({ id: "mem-1", content: "new text", visibility: "private" });
  });
});

describe("the question", () => {
  test("is asked once for all updates of a client, also for two that start together", async () => {
    const { memory } = client();
    await Promise.all([memory.update("mem-1", "one"), memory.update("mem-1", "two")]);
    await memory.update("mem-1", "three");
    expect(questions()).toBe(1);
    expect(writes().map((request) => request.method)).toEqual(["PATCH", "PATCH", "PATCH"]);
  });

  test("is asked again after a request that got no answer, and the new answer counts", async () => {
    const { memory } = client();
    health = [{ ok: true, version: "0.61.0" }, PATCHES];
    await memory.update("mem-1", "one");
    const works = answer;
    answer = () => new TypeError("fetch failed");
    await expect(memory.update("mem-1", "two")).rejects.toThrow("fetch failed");
    answer = works;
    await memory.update("mem-1", "three");
    expect(questions()).toBe(2);
    expect(writes().map((request) => request.method)).toEqual(["PUT", "PUT", "PATCH"]);
  });

  test("is not asked again after a refusal", async () => {
    const { memory } = client();
    const works = answer;
    answer = () => json({ error: "forbidden" }, 403);
    await expect(memory.update("mem-1", "one")).rejects.toThrow("403");
    answer = works;
    await memory.update("mem-1", "two");
    expect(questions()).toBe(1);
  });

  for (const [name, failure] of [["503", json({ ok: false }, 503)], ["no answer", new TypeError("fetch failed")]] as const) test(`is asked again at the next update after ${name}`, async () => {
    const { memory } = client();
    health = [failure, PATCHES];
    await memory.update("mem-1", "one");
    await memory.update("mem-1", "two");
    expect(questions()).toBe(2);
    expect(writes().map((request) => request.method)).toEqual(["PUT", "PATCH"]);
  });
});

describe("a memory that changed during the write", () => {
  const changed = { error: "stored_row_changed", message: "Memory row did not match the expected state" };
  const failure = (run: Promise<unknown>) => run.then(() => { throw new Error("the write was not refused"); }, (err: any) => err);

  test("the error of a PATCH and of a PUT says so and what to do, and keeps status and body", async () => {
    answer = () => json(changed, 409);
    for (const options of [{}, { hostSource: HOST_SOURCE }]) {
      const err = await failure(client().memory.update("mem-1", "new text", options));
      expect(err.message).toBe(`Flair ${options.hostSource ? "PUT" : "PATCH"} /Memory/mem-1 → 409: ${MEMORY_CHANGED_MESSAGE} ${JSON.stringify(changed)}`);
      expect(err).toMatchObject({ status: 409, body: JSON.stringify(changed) });
    }
  });

  test("another refusal, another status and another table keep today's message", async () => {
    const flair = client();
    answer = () => json({ error: "skill_head_missing" }, 409);
    expect((await failure(flair.memory.update("mem-1", "new text"))).message).toBe('Flair PATCH /Memory/mem-1 → 409: {"error":"skill_head_missing"}');
    answer = () => json(changed, 500);
    expect((await failure(flair.memory.update("mem-1", "new text"))).message).not.toContain(MEMORY_CHANGED_MESSAGE);
    answer = () => json(changed, 409);
    expect((await failure(flair.request("PUT", "/Soul/a", {}))).message).not.toContain(MEMORY_CHANGED_MESSAGE);
    expect((await failure(flair.request("DELETE", "/Memory/mem-1"))).message).not.toContain(MEMORY_CHANGED_MESSAGE);
  });
});
