/**
 * flair#3405 slice 1 — the search trace through a real Harper.
 *
 * Drives the REST SemanticSearch resource with a signed agent request and the
 * MCP `memory_search` / `skill_search` wrappers through the inproc-app fixture,
 * so the traced paths are the shipped ones. Retrieval runs in `bm25-only` mode:
 * the assertions are about which calls write a line and what the line holds,
 * not about embedding ranking, and this keeps the suite free of the model.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  } catch {
    return null;
  }
}

function lineFiles(): string[] {
  return (listTraceDir() ?? []).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".query.jsonl"));
}

function readLines(): any[] {
  const out: any[] = [];
  for (const file of lineFiles()) {
    let text = "";
    try { text = readFileSync(join(traceDir(), file), "utf8"); } catch { continue; }
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      out.push(JSON.parse(raw));
    }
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
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      out.push(JSON.parse(raw));
    }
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
  await ops({ operation: "sql", sql: "DELETE FROM flair.MemoryHitStat" });
  const count = await ops({ operation: "sql", sql: "SELECT COUNT(*) AS n FROM flair.MemoryHitStat" });
  const rows = Array.isArray(count.body) ? count.body : [];
  expect(Number(rows[0]?.n ?? 0)).toBe(0);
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
    try { rmSync(path); } catch { /* already absent */ }
  }
}

async function memorySearchViaMcp(agentId: string, query: string, isAdmin = false): Promise<any> {
  const res = await fleet("mcpTool", {
    agentId, tool: "memory_search", args: { query, limit: 5 }, isAdmin,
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
    serverEnv: { FLAIR_SEARCH_TRACE: "1", FLAIR_RETRIEVAL_MODE: "bm25-only" },
  });

  await fleet("register", { id: AUTHOR });
  await fleet("register", { id: READER.id, publicKey: READER.publicKey });

  const a = await fleet("postMemory", {
    agentId: AUTHOR,
    record: { agentId: AUTHOR, content: CONTENT_A, tags: ["keep"], visibility: "shared", durability: "standard" },
  });
  keepId = a?.value?.id;
  expect(typeof keepId, `seed A returned no id: ${JSON.stringify(a).slice(0, 300)}`).toBe("string");

  const b = await fleet("postMemory", {
    agentId: AUTHOR,
    record: { agentId: AUTHOR, content: CONTENT_B, tags: ["drop"], visibility: "shared", durability: "standard" },
  });
  dropId = b?.value?.id;
  expect(typeof dropId, `seed B returned no id: ${JSON.stringify(b).slice(0, 300)}`).toBe("string");

  await fleet("postMemory", {
    agentId: AUTHOR,
    record: {
      agentId: AUTHOR, content: `skill ${TOKEN} procedure`, tags: [SKILL_TAG],
      trigger: `${TOKEN} skill trigger`, visibility: "shared", durability: "persistent",
    },
  });
}, 300_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) await rm(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3405 — search trace on a real Harper", () => {
  test("unavailable without the marker: no file and no directory", async () => {
    const res = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(res.status).toBe(200);
    offText = res.text;
    expect(listTraceDir()).toBeNull();
  }, 60_000);

  test("writing: results are byte-identical and one line carries the documented fields", async () => {
    const ids: string[] = (JSON.parse(offText).results ?? []).map((r: any) => r.id);
    expect(ids.length).toBeGreaterThan(0);
    // Reset the hit-stat overlay so the second response is compared on the same
    // observable pre-hit state as the first.
    await settle();
    await fleet("resetSearchHitStats");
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
    expect(line.legs.fused[0].id).toBe(keepId);
    expect(typeof line.legs.fused[0].updatedAt === "string" || line.legs.fused[0].updatedAt === null).toBe(true);
    expect(line.returned).toEqual(ids);
    expect(line.abstained).toBe(false);
    expect(line.guarded).toBe(false);
    expect(listTraceDir()).toContain("hmac-key");
  }, 60_000);

  test("trace files are private: 0600 files and a 0700 directory", async () => {
    if (process.platform === "win32") return;
    const files = listTraceDir() ?? [];
    const lineFile = files.find((f) => f.endsWith(".jsonl") && !f.endsWith(".query.jsonl"));
    const queryFile = files.find((f) => f.endsWith(".query.jsonl"));
    expect(lineFile).toBeTruthy();
    expect(queryFile).toBeTruthy();
    // Read first, then stat: assert on what was read, not a pre-checked path.
    expect(readFileSync(join(traceDir(), lineFile!), "utf8").length).toBeGreaterThan(0);
    expect(readFileSync(join(traceDir(), queryFile!), "utf8").length).toBeGreaterThan(0);
    expect(readFileSync(join(traceDir(), "hmac-key")).length).toBe(32);
    expect(statSync(join(traceDir(), lineFile!)).mode & 0o777).toBe(0o600);
    expect(statSync(join(traceDir(), queryFile!)).mode & 0o777).toBe(0o600);
    expect(statSync(join(traceDir(), "hmac-key")).mode & 0o777).toBe(0o600);
    expect(statSync(traceDir()).mode & 0o777).toBe(0o700);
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
    const entry = readQueryEntries().find((q) => q.qh === written[0].qh);
    expect(entry).toBeTruthy();
    expect(entry.text).toBe("12345");

    const after = qhSnapshot();
    const next = await signedPost("/SemanticSearch", { q: `${QUERY} after numeric`, tag: "keep", limit: 5 });
    expect(next.status).toBe(200);
    const writtenNext = await waitForNewPath("rest", after);
    expect(writtenNext.length).toBe(1);
    expect(writtenNext[0].agentId).toBe(READER.id);
  });

  test("the mcp memory_search path writes a line labelled mcp", async () => {
    const before = qhSnapshot();
    await memorySearchViaMcp(READER.id, `${QUERY} mcp`);
    const written = await waitForNewPath("mcp", before);
    expect(written.length).toBe(1);
    expect(written[0].agentId).toBe(READER.id);
  }, 60_000);

  test("the skill_search path writes a line labelled skill with the skill tag", async () => {
    const before = qhSnapshot();
    const res = await fleet("mcpTool", {
      agentId: READER.id, tool: "skill_search", args: { task: `${QUERY} skill`, limit: 5 },
    });
    expect(res.ok, `mcpTool skill_search failed: ${JSON.stringify(res).slice(0, 400)}`).toBe(true);
    const written = await waitForNewPath("skill", before);
    expect(written.length).toBe(1);
    expect(written[0].filters.tag).toBe(SKILL_TAG);
  }, 60_000);

  test("a filtered-out candidate is absent from every leg list", async () => {
    const before = qhSnapshot();
    const res = await signedPost("/SemanticSearch", { q: `${QUERY} filter`, tag: "keep", limit: 5 });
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
    expect(line.returned).toEqual([]);
  }, 60_000);

  test("neither content nor query text appears in the line file; the query text is in the query file", async () => {
    const lineText = lineFiles().map((f) => readFileSync(join(traceDir(), f), "utf8")).join("\n");
    expect(lineText).not.toContain(TOKEN);
    expect(lineText).not.toContain(CONTENT_A);
    expect(lineText).not.toContain(CONTENT_B);
    const queries = readQueryEntries();
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.some((q) => q.text === QUERY)).toBe(true);
    expect(queries.some((q) => q.text === QUERY && /^[0-9a-f]{64}$/.test(q.qh))).toBe(true);
  }, 60_000);

  test("removing the marker stops writing at the next search, with no restart", async () => {
    await settle();
    const before = realLines().length;
    putMarker(false);
    const off = await signedPost("/SemanticSearch", { q: QUERY, tag: "keep", limit: 5 });
    expect(off.status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(realLines().length).toBe(before);

    putMarker(true);
    const qhs = qhSnapshot();
    const on = await signedPost("/SemanticSearch", { q: `${QUERY} marker`, tag: "keep", limit: 5 });
    expect(on.status).toBe(200);
    const written = await waitForNewPath("rest", qhs);
    expect(written.length).toBe(1);
  }, 60_000);

  test("unscoped, admin, bootstrap and empty-query searches write nothing", async () => {
    await settle();
    const before = realLines().length;

    const unscoped = await fleet("semanticRecallUnscoped", { q: QUERY, limit: 5 });
    expect(unscoped.ok, `unscoped search failed: ${JSON.stringify(unscoped).slice(0, 300)}`).toBe(true);

    await memorySearchViaMcp(READER.id, QUERY, true);

    const bootstrap = await fleet("bootstrapViaMcp", { agentId: READER.id, args: { maxTokens: 2000 } });
    expect(bootstrap.ok, `bootstrap failed: ${JSON.stringify(bootstrap).slice(0, 300)}`).toBe(true);

    const empty = await signedPost("/SemanticSearch", { q: "", limit: 5 });
    expect(empty.status).toBe(200);

    await new Promise((r) => setTimeout(r, 400));
    expect(realLines().length).toBe(before);
  }, 90_000);
});
