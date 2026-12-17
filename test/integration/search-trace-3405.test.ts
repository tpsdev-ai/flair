/**
 * flair#3405 slice 1 — the search trace through a real Harper.
 *
 * Drives the REST SemanticSearch resource with a signed agent request and the
 * MCP `memory_search` / `skill_search` wrappers through the inproc-app fixture,
 * so the traced paths are the shipped ones. Retrieval runs in `bm25-only` mode:
 * the assertions are about which calls write a line and what the line holds, and
 * that arm never computes a QUERY embedding (stored writes still ask the
 * embedding provider for one, and boot registers it).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import {
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");
const TRACE_DIR = "search-trace";
const MARKER = "search-trace.on";
const SKILL_TAG = "skill";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function agentHeader(agent: TestAgent, method: string, urlPath: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${urlPath}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

const sfx = Date.now().toString(36);
const AUTHOR = `trace-author-${sfx}`;
const READER = mkAgent(`trace-reader-${sfx}`);
const TOKEN = `zqxwtrace${sfx}`;
const QUERY = `${TOKEN} release notes`;
const CONTENT_A = `alpha ${TOKEN} shared launch memo`;
const CONTENT_B = `beta ${TOKEN} filtered candidate`;

let harper: HarperInstance;
let appDir: string;
let keepId = "";
let dropId = "";
let privateId = "";
let offText = "";

async function fleet(op: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify({ op, ...body }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AgentFleet ${op} → HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function signedPost(urlPath: string, body: Record<string, unknown>): Promise<{ status: number; text: string; value: any }> {
  const res = await fetch(`${harper.httpURL}${urlPath}`, {
    method: "POST",
    headers: { Authorization: agentHeader(READER, "POST", urlPath), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, value: text ? JSON.parse(text) : null };
}

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(operation),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function traceDir(): string {
  return join(harper.installDir, TRACE_DIR);
}

function listTraceDir(): string[] | null {
  try {
    return readdirSync(traceDir());
  } catch (err: any) { if (err?.code === "ENOENT") return null; throw err; }
}

function lineFiles(): string[] {
  return (listTraceDir() ?? []).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".query.jsonl"));
}

/** Parse the complete lines of a file another worker may be appending to. */
function completeLines(text: string): any[] {
  const parts = text.split("\n");
  if (!text.endsWith("\n")) parts.pop(); // a trailing partial line is not yet a record
  const out: any[] = [];
  for (const raw of parts) {
    if (raw.trim() === "") continue;
    out.push(JSON.parse(raw));
  }
  return out;
}

function readLines(): any[] {
  const out: any[] = [];
  for (const file of lineFiles()) {
    let text = "";
    try { text = readFileSync(join(traceDir(), file), "utf8"); } catch { continue; }
    out.push(...completeLines(text));
  }
  return out;
}

function realLines(): any[] {
  return readLines().filter((l) => l.kind === undefined);
}

function queryFiles(): string[] {
  return (listTraceDir() ?? []).filter((f) => f.endsWith(".query.jsonl"));
}

function readQueryEntries(): any[] {
  const out: any[] = [];
  for (const file of queryFiles()) {
    let text = "";
    try { text = readFileSync(join(traceDir(), file), "utf8"); } catch { continue; }
    out.push(...completeLines(text));
  }
  return out;
}

async function waitFor(fn: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

async function settle(ms = 350): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Clear the search-hit overlay so two responses compare on the same state. */
async function clearHitStats(): Promise<void> {
  const reset = await fleet("resetSearchHitStats");
  expect(reset.ok, `resetSearchHitStats failed: ${JSON.stringify(reset).slice(0, 300)}`).toBe(true);
  const deleted = await ops({ operation: "sql", sql: "DELETE FROM flair.MemoryHitStat" });
  expect(deleted.status, `DELETE MemoryHitStat: ${JSON.stringify(deleted.body).slice(0, 300)}`).toBe(200);
  const count = await ops({ operation: "sql", sql: "SELECT COUNT(*) AS n FROM flair.MemoryHitStat" });
  expect(count.status, `SELECT MemoryHitStat: ${JSON.stringify(count.body).slice(0, 300)}`).toBe(200);
  const rows = Array.isArray(count.body) ? count.body : [];
  // A missing row is a failed read, not a zero.
  expect(rows.length).toBe(1);
  expect([0, "0"]).toContain(rows[0]?.n);
}

/**
 * Snapshot the JSONL files after flushing the current writer. An absent directory
 * gives an empty snapshot. Other enumeration and file-read errors propagate.
 */
function traceSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of listTraceDir() ?? []) {
    if (!file.endsWith(".jsonl")) continue;
    out[file] = readFileSync(join(traceDir(), file), "utf8");
  }
  return out;
}

/** Wait until the server's current writer has flushed its queue. */
async function flushTrace(): Promise<void> {
  const res = await fleet("traceFlush");
  expect(res.ok, `traceFlush failed: ${JSON.stringify(res).slice(0, 300)}`).toBe(true);
}

/** Snapshot the qh set so a test can identify lines written by its own search. */
function qhSnapshot(): Set<string> {
  return new Set(realLines().map((l) => l.qh).filter((q) => typeof q === "string"));
}

async function waitForNewPath(pathName: string, before: Set<string>, timeoutMs = 8000): Promise<any[]> {
  await waitFor(() => realLines().some((l) => l.path === pathName && !before.has(l.qh)), timeoutMs);
  return realLines().filter((l) => l.path === pathName && !before.has(l.qh));
}

function putMarker(present: boolean): void {
  const path = join(harper.installDir, MARKER);
  if (present) writeFileSync(path, "");
  else {
    rmSync(path, { force: true });
  }
}

async function memorySearchViaMcp(agentId: string, query: string, isAdmin = false, limit = 5): Promise<any> {
  const res = await fleet("mcpTool", {
    agentId, tool: "memory_search", args: { query, limit }, isAdmin,
  });
  expect(res.ok, `mcpTool memory_search failed: ${JSON.stringify(res).slice(0, 400)}`).toBe(true);
  return res.value;
}

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), "flair-inproc-trace-"));
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({
    cwd: appDir,
    harperBinDir: REPO_ROOT,
    serverEnv: {
      FLAIR_SEARCH_TRACE: "1",
      FLAIR_RETRIEVAL_MODE: "bm25-only",
      // The one-hour setting controls age expiry; the future tolerance is
      // independent.
      FLAIR_SEARCH_TRACE_WINDOW_HOURS: "1",
    },
  });

  await fleet("register", { id: AUTHOR });
  await fleet("register", { id: READER.id, publicKey: READER.publicKey });

  const a = await fleet("postMemory", {
    agentId: AUTHOR,
    record: { agentId: AUTHOR, content: CONTENT_A, tags: ["keep"], visibility: "shared", durability: "standard" },
  });
  keepId = a?.value?.id;
  expect(typeof keepId, `seed A returned no id: ${JSON.stringify(a).slice(0, 300)}`).toBe("string");

  // More matching records than the bounded-slice cases request; the filtered
  // case below requests ten, so its list is the whole match set.
  for (let i = 2; i <= 5; i++) {
    await fleet("postMemory", {
      agentId: AUTHOR,
      record: {
        agentId: AUTHOR, content: `alpha ${TOKEN} launch note ${i}`,
        tags: ["keep"], visibility: "shared", durability: "standard",
      },
    });
  }

  const b = await fleet("postMemory", {
    agentId: AUTHOR,
    record: { agentId: AUTHOR, content: CONTENT_B, tags: ["drop"], visibility: "shared", durability: "standard" },
  });
  dropId = b?.value?.id;
  expect(typeof dropId, `seed B returned no id: ${JSON.stringify(b).slice(0, 300)}`).toBe("string");

  // Negative control: another agent's PRIVATE matching row.
  const priv = await fleet("postMemory", {
    agentId: AUTHOR,
    record: {
      agentId: AUTHOR, content: `gamma ${TOKEN} private memo`,
      tags: ["keep"], visibility: "private", durability: "standard",
    },
  });
  privateId = priv?.value?.id;
  expect(typeof privateId, `seed private returned no id: ${JSON.stringify(priv).slice(0, 300)}`).toBe("string");

  // An own memory for the reader, alongside the other seeded rows.
  const own = await fleet("postMemory", {
    agentId: READER.id,
    record: {
      agentId: READER.id, content: `delta ${TOKEN} own note`,
      tags: ["keep"], visibility: "shared", durability: "standard",
    },
  });
  expect(typeof own?.value?.id, `seed own returned no id: ${JSON.stringify(own).slice(0, 300)}`).toBe("string");

  for (let i = 1; i <= 4; i++) {
    await fleet("postMemory", {
      agentId: AUTHOR,
      record: {
        agentId: AUTHOR, content: `skill ${TOKEN} procedure ${i}`, tags: [SKILL_TAG],
        trigger: `${TOKEN} skill trigger ${i}`, visibility: "shared", durability: "persistent",
      },
    });
  }
}, 300_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) await rm(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3405 — search trace on a real Harper", () => {
  test("available without the marker: no file and no directory", async () => {
    // The instance is available and the search succeeds; only writing is off.
    const res = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(res.status).toBe(200);
    offText = res.text;
    expect(listTraceDir()).toBeNull();
  }, 60_000);

  test("this BM25-only fixture returns identical decoded response text with the marker off and on", async () => {
    const ids: string[] = (JSON.parse(offText).results ?? []).map((r: any) => r.id);
    expect(ids.length).toBeGreaterThan(0);
    // Reset the hit-stat overlay so the second response is compared on the same
    // observable pre-hit state as the first.
    await settle();
    await clearHitStats();

    putMarker(true);
    const res = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(res.status).toBe(200);
    expect(res.text).toBe(offText);

    expect(await waitFor(() => realLines().length >= 1)).toBe(true);
    const line = realLines()[0]!;
    expect(line.schemaVersion).toBe(1);
    expect(line.buildCommit === null || /^[0-9a-f]{40}$/.test(line.buildCommit)).toBe(true);
    expect(line.retrievalMode).toBe("bm25-only");
    expect(Number.isNaN(Date.parse(line.timestamp))).toBe(false);
    expect(line.path).toBe("rest");
    expect(line.agentId).toBe(READER.id);
    expect(line.filters.limit).toBe(5);
    expect(line.filters.tag).toBe("keep");
    expect(line.qh).toMatch(/^[0-9a-f]{64}$/);
    expect(Array.isArray(line.legs.vector)).toBe(true);
    expect(Array.isArray(line.legs.bm25)).toBe(true);
    expect(Array.isArray(line.legs.fused)).toBe(true);
    expect(line.legs.fused.map((e: any) => e.id)).toContain(keepId);
    expect(typeof line.legs.fused[0].updatedAt === "string" || line.legs.fused[0].updatedAt === null).toBe(true);
    expect(line.returned).toEqual(ids);
    expect(line.abstained).toBe(false);
    expect(line.guarded).toBe(false);
    expect(listTraceDir()).toContain("hmac-key");

    // A switch outside its window is identical to OFF: the same decoded response
    // text for this fixture and no additional complete ordinary line, both for
    // an expired time and for one set ahead.
    const switchPath = join(harper.installDir, MARKER);
    await flushTrace();
    const writtenLines = realLines().length;
    try {
      for (const when of [new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() + 60 * 60 * 1000)]) {
        utimesSync(switchPath, when, when);
        await flushTrace();
        await clearHitStats();
        const outside = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
        expect(outside.status).toBe(200);
        expect(outside.text).toBe(offText);
        await flushTrace();
        expect(realLines().length).toBe(writtenLines);
      }
    } finally {
      // Touching the switch re-opens the window for the running process.
      utimesSync(switchPath, new Date(), new Date());
    }
    const reopened = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(reopened.status).toBe(200);
    expect(await waitFor(() => realLines().length > writtenLines)).toBe(true);
  }, 60_000);

  test("the recorded returned ids equal the REST results in order, with the same legs", async () => {
    const before = qhSnapshot();
    const res = await signedPost("/SemanticSearch", { q: `${QUERY} bounded`, tag: "keep", limit: 2, includeLegs: true });
    expect(res.status).toBe(200);
    const ids: string[] = (res.value.results ?? []).map((r: any) => r.id);
    expect(ids.length).toBe(2);
    const written = await waitForNewPath("rest", before);
    expect(written.length).toBe(1);
    const line = written[0];
    expect(line.returned).toEqual(ids);
    expect(line.legs.vector.map((e: any) => e.id)).toEqual(res.value.legs.hnsw);
    expect(line.legs.bm25.map((e: any) => e.id)).toEqual(res.value.legs.bm25);
    expect(line.legs.fused.map((e: any) => e.id)).toEqual(res.value.legs.fused);
    // Another agent's private row is neither returned nor observed.
    const everyId = [...line.legs.vector, ...line.legs.bm25, ...line.legs.fused].map((e: any) => e.id);
    expect(everyId).not.toContain(privateId);
    expect(ids).not.toContain(privateId);
  }, 60_000);

  test("the recorded filters object carries the request's discriminating values", async () => {
    const before = qhSnapshot();
    const since = "2020-01-01T00:00:00.000Z";
    const asOf = "2030-01-01T00:00:00.000Z";
    const res = await signedPost("/SemanticSearch", {
      q: `${QUERY} filters`, tag: "keep", subjects: ["Launch", "MEMO"], since, asOf,
      minScore: 0.1, includeSuperseded: true, limit: 3,
    });
    expect(res.status).toBe(200);
    const written = await waitForNewPath("rest", before);
    expect(written.length).toBe(1);
    expect(written[0].filters).toEqual({
      limit: 3,
      tag: "keep",
      subjects: ["launch", "memo"],
      since,
      asOf,
      minScore: 0.1,
      includeSuperseded: true,
      mode: "bm25-only",
    });
  }, 60_000);

  test("the line carries the running build's commit", async () => {
    const info = JSON.parse(readFileSync(join(REPO_ROOT, "dist", "build-info.json"), "utf8"));
    expect(typeof info.commit).toBe("string");
    expect(info.commit).toMatch(/^[0-9a-f]{40}$/);
    const line = realLines()[0];
    expect(line).toBeTruthy();
    expect(line.buildCommit).toBe(info.commit);
  });

  test("trace files are private: 0600 files and a 0700 directory", async () => {
    if (process.platform === "win32") return;
    const files = listTraceDir() ?? [];
    const lineFile = files.find((f) => f.endsWith(".jsonl") && !f.endsWith(".query.jsonl"));
    const queryFile = files.find((f) => f.endsWith(".query.jsonl"));
    expect(lineFile).toBeTruthy();
    expect(queryFile).toBeTruthy();
    // Read and fstat the SAME descriptor, so the mode asserted is the file read.
    for (const [name, exact] of [[lineFile!, null], [queryFile!, null], ["hmac-key", 32]] as const) {
      const fd = openSync(join(traceDir(), name), "r");
      try {
        const text = readFileSync(fd);
        if (exact === null) expect(text.length).toBeGreaterThan(0);
        else expect(text.length).toBe(exact);
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      } finally {
        closeSync(fd);
      }
    }
    const dirFd = openSync(traceDir(), "r");
    try {
      expect(fstatSync(dirFd).mode & 0o777).toBe(0o700);
    } finally {
      closeSync(dirFd);
    }
  });

  test("the key is 32 bytes and qh is its HMAC-SHA-256 of the query text", async () => {
    const key = readFileSync(join(traceDir(), "hmac-key"));
    expect(key.length).toBe(32);
    const line = realLines()[0];
    expect(line).toBeTruthy();
    const entry = readQueryEntries().find((q) => q.qh === line.qh);
    expect(entry).toBeTruthy();
    const expected = createHmac("sha256", key).update(entry.text).digest("hex");
    expect(line.qh).toBe(expected);
    expect(entry.qh).toBe(expected);
  });

  test("the bm25 leg carries the stored updatedAt for every id it lists", async () => {
    const line = realLines().find(
      (l) => l.path === "rest" && l.legs.bm25.some((e: any) => e.id === keepId),
    );
    expect(line).toBeTruthy();
    const rows = await ops({ operation: "sql", sql: "SELECT id, updatedAt FROM flair.Memory" });
    const stored = new Map<string, string>((rows.body ?? []).map((r: any) => [r.id, r.updatedAt]));
    expect(line.legs.bm25.map((e: any) => e.id)).toContain(keepId);
    for (const entry of line.legs.bm25) {
      expect(typeof entry.updatedAt).toBe("string");
      expect(entry.updatedAt).toBe(stored.get(entry.id));
    }
  });

  test("a numeric q is traced as text and the worker keeps writing", async () => {
    const before = qhSnapshot();
    const res = await signedPost("/SemanticSearch", { q: 12345, tag: "keep", limit: 5 });
    expect(res.status).toBe(200);
    const written = await waitForNewPath("rest", before);
    expect(written.length).toBe(1);
    // The line is appended before its query entry; wait for the entry, then find it.
    expect(await waitFor(() => readQueryEntries().some((q) => q.qh === written[0].qh))).toBe(true);
    const entry = readQueryEntries().find((q) => q.qh === written[0].qh);
    expect(entry).toBeTruthy();
    expect(entry.text).toBe("12345");

    const after = qhSnapshot();
    const next = await signedPost("/SemanticSearch", { q: `${QUERY} after numeric`, tag: "keep", limit: 5 });
    expect(next.status).toBe(200);
    const writtenNext = await waitForNewPath("rest", after);
    expect(writtenNext.length).toBe(1);
    expect(writtenNext[0].agentId).toBe(READER.id);
  }, 60_000);

  test("the mcp memory_search path records the same bounded ids it returns", async () => {
    const before = qhSnapshot();
    const value = await memorySearchViaMcp(READER.id, `${QUERY} mcp`, false, 2);
    const ids: string[] = (value.results ?? []).map((r: any) => r.id);
    expect(ids.length).toBe(2);
    const written = await waitForNewPath("mcp", before);
    expect(written.length).toBe(1);
    expect(written[0].agentId).toBe(READER.id);
    expect(written[0].returned).toEqual(ids);
  }, 60_000);

  test("the skill_search path records the same bounded ids it returns", async () => {
    const before = qhSnapshot();
    const res = await fleet("mcpTool", {
      agentId: READER.id, tool: "skill_search", args: { task: `${QUERY} skill`, limit: 2 },
    });
    expect(res.ok, `mcpTool skill_search failed: ${JSON.stringify(res).slice(0, 400)}`).toBe(true);
    const ids: string[] = (res.value.results ?? []).map((card: any) => card.id);
    expect(ids.length).toBe(2);
    const written = await waitForNewPath("skill", before);
    expect(written.length).toBe(1);
    expect(written[0].filters.tag).toBe(SKILL_TAG);
    expect(written[0].returned).toEqual(ids);
  }, 60_000);

  test("a filtered-out candidate is absent from every leg list", async () => {
    const before = qhSnapshot();
    const res = await signedPost("/SemanticSearch", { q: `${QUERY} filter`, tag: "keep", limit: 10 });
    expect(res.status).toBe(200);
    const returned: string[] = (res.value.results ?? []).map((r: any) => r.id);
    expect(returned).toContain(keepId);
    expect(returned).not.toContain(dropId);
    const written = await waitForNewPath("rest", before);
    expect(written.length).toBe(1);
    const line = written[0];
    const everyLegId = [...line.legs.vector, ...line.legs.bm25, ...line.legs.fused].map((e: any) => e.id);
    expect(everyLegId).not.toContain(dropId);
  }, 60_000);

  test("a minScore-filtered candidate is absent from the fused leg", async () => {
    const before = qhSnapshot();
    const res = await signedPost("/SemanticSearch", { q: `${QUERY} minscore`, limit: 5, minScore: 0.9 });
    expect(res.status).toBe(200);
    expect(res.value.results).toEqual([]);
    const written = await waitForNewPath("rest", before);
    expect(written.length).toBe(1);
    const line = written[0];
    expect(line.legs.fused).toEqual([]);
    expect(line.legs.bm25.map((e: any) => e.id)).toContain(keepId);
    expect(line.returned).toEqual([]);
  }, 60_000);

  test("line files omit the query field and query files contain the query text", async () => {
    const lineText = lineFiles().map((f) => readFileSync(join(traceDir(), f), "utf8")).join("\n");
    for (const line of readLines()) {
      expect("text" in line).toBe(false);
      expect("q" in line).toBe(false);
    }
    // The line omits the query field. Raw filters can repeat query text. This
    // fixture's token is absent.
    expect(lineText).not.toContain(TOKEN);
    expect(lineText).not.toContain(CONTENT_A);
    expect(lineText).not.toContain(CONTENT_B);
    const queries = readQueryEntries();
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.some((q) => q.text === QUERY)).toBe(true);
    expect(queries.some((q) => q.text === QUERY && /^[0-9a-f]{64}$/.test(q.qh))).toBe(true);
  }, 60_000);

  test("removing the marker stops writing at the next search, with no restart", async () => {
    await flushTrace();
    const before = realLines().length;
    putMarker(false);
    const off = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(off.status).toBe(200);
    await flushTrace();
    expect(realLines().length).toBe(before);

    putMarker(true);
    const qhs = qhSnapshot();
    const on = await signedPost("/SemanticSearch", { q: `${QUERY} marker`, tag: "keep", limit: 5 });
    expect(on.status).toBe(200);
    const written = await waitForNewPath("rest", qhs);
    expect(written.length).toBe(1);
  }, 60_000);

  test("unscoped, admin and empty-query searches leave the JSONL snapshot unchanged", async () => {
    putMarker(true);
    await flushTrace();
    const before = traceSnapshot();

    const unscoped = await fleet("semanticRecallUnscoped", { q: QUERY, limit: 5 });
    expect(unscoped.ok, `unscoped search failed: ${JSON.stringify(unscoped).slice(0, 300)}`).toBe(true);
    // The call succeeded and returned rows; writing nothing is the assertion.
    expect(Array.isArray(unscoped.value)).toBe(true);
    expect(unscoped.value.length).toBeGreaterThan(0);

    const admin = await memorySearchViaMcp(READER.id, QUERY, true);
    expect(Array.isArray(admin.results)).toBe(true);
    expect(admin.results.length).toBeGreaterThan(0);

    const empty = await signedPost("/SemanticSearch", { q: "", limit: 5 });
    expect(empty.status).toBe(200);

    await flushTrace();
    expect(traceSnapshot()).toEqual(before);
  }, 90_000);

  test("bootstrap returns the matching teammate finding and leaves the JSONL snapshot unchanged", async () => {
    putMarker(true);
    await flushTrace();
    const before = traceSnapshot();
    const bootstrap = await fleet("bootstrapViaMcp", {
      agentId: READER.id,
      args: { currentTask: `${TOKEN} release notes`, maxTokens: 4000 },
    });
    expect(bootstrap.ok, `bootstrap failed: ${JSON.stringify(bootstrap).slice(0, 300)}`).toBe(true);
    // The matching teammate finding witnesses task retrieval.
    expect(bootstrap.value.teammateFindings.map((f: any) => f.id))
      .toContain(keepId);

    await flushTrace();
    expect(traceSnapshot()).toEqual(before);
  }, 90_000);

  test("the recompute script matches every mcp and rest line this suite wrote", async () => {
    putMarker(true);
    await flushTrace();
    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "search-trace-recompute.mjs"), traceDir()],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(result.error).toBeUndefined();
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    const raw = (result.stdout ?? "").split("\n").find((l) => l.startsWith("SUMMARY "));
    expect(raw).toBeTruthy();
    const counts = JSON.parse(raw!.slice("SUMMARY ".length));
    expect(counts.mismatches).toBe(0);
    // Recount the flushed line files the script read.
    const records: any[] = [];
    for (const file of lineFiles()) {
      const text = readFileSync(join(traceDir(), file), "utf8");
      for (const row of text.split("\n")) {
        if (row.trim() === "") continue;
        records.push(JSON.parse(row));
      }
    }
    expect(counts.lines).toBe(records.length);
    expect(counts.unparseable).toBe(0);
    expect(counts.markers).toBe(records.filter((row) => typeof row.kind === "string").length);
    expect(counts.skipped.skill).toBe(records.filter((row) => row.path === "skill").length);
    expect(counts.compared).toBe(
      records.filter(
        (row) =>
          (row.path === "mcp" || row.path === "rest") &&
          row.abstained === false &&
          row.guarded === false,
      ).length,
    );
    expect(counts.comparedByPath.mcp).toBeGreaterThan(0);
    expect(counts.comparedByPath.rest).toBeGreaterThan(0);
  }, 120_000);
  test("a linked trace directory is refused: bytes unchanged, one stderr line, target untouched", async () => {
    putMarker(true);
    const stored = join(harper.installDir, "stored-trace");
    await rm(stored, { recursive: true, force: true });
    await mkdir(stored, { recursive: true, mode: 0o700 });
    const key = Buffer.alloc(32, 11);
    writeFileSync(join(stored, "hmac-key"), key, { mode: 0o600 });
    writeFileSync(join(stored, "sentinel.txt"), "keep me\n", { mode: 0o600 });
    const before = hashTree(stored);
    await rm(traceDir(), { recursive: true, force: true });
    await symlink(stored, traceDir(), "dir");
    const parentBefore = readdirSync(harper.installDir).sort();

    await settle();
    await clearHitStats();
    const res = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(res.status).toBe(200);
    expect(res.text).toBe(offText);

    const expected = `search-trace: refusing to trace ${traceDir()}: the trace directory must be a real directory`;
    const refusalLines = () => (harper.getLog?.() ?? "").split("\n").filter((l) => l === expected);
    expect(await waitFor(() => refusalLines().length === 1)).toBe(true);
    expect(refusalLines()).toHaveLength(1);

    // A second search adds no line. The overlay is reset so the response
    // compares on the same pre-hit state as `offText`.
    await settle();
    await clearHitStats();
    const second = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(second.text).toBe(offText);
    await flushTrace();
    await settle();
    expect(refusalLines()).toHaveLength(1);

    // The path is still the link, the parent has the same entries, and the
    // target tree is unchanged.
    expect(lstatSync(traceDir()).isSymbolicLink()).toBe(true);
    expect(hashTree(stored)).toBe(before);
    expect(readdirSync(harper.installDir).sort()).toEqual(parentBefore);
  }, 90_000);
});

/** Sorted filenames, sizes and bytes of a directory's files; each body is read before its stat. */
function hashTree(dir: string): string {
  const parts: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const body = readFileSync(join(dir, name));
    const st = lstatSync(join(dir, name));
    parts.push(`${name}:${st.size}:${body.toString("base64")}`);
  }
  return parts.join("|");
}
