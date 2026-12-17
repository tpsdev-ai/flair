/**
 * memory-sync-fields-exposure-3040.test.ts — flair#3040.
 *
 * Declares the five Memory fields the federation sender names in its narrow
 * projection (`meta`, `kind`, `_originatorInstanceId`, `_syncedFrom`,
 * `_syncedAt`) in schemas/memory.graphql. One Memory row carrying all five is
 * read on two real Harper boots: boot 1 from the schema WITHOUT the
 * declarations, boot 2 from the worktree schema. On each boot the test checks
 * `describe_table` for the five, and checks the seeded row on seven surfaces
 * (checkBoot). Six captured values must be identical on both boots.
 *
 * Harness: two boots share ONE data dir (pattern: hnsw-graph-heal-e2e). Boot 1
 * is a temp overlay of the worktree whose only change is that the five
 * declarations are removed. Boot 2 is the worktree itself. On boot 1 a signed
 * PUT creates the row and an operations-API update adds the five fields. Each
 * boot then runs resetRow before capturing.
 *
 * The feed surface is captured with a sentinel: after the sentinel's event
 * arrives, one operations-API update resubmits the stored JSON value of the
 * row, and the value of the next event for the row is compared.
 *
 * Names are neutral; no fleet host or agent is named.
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { SignJWT, importPKCS8 } from "jose";
import { FEDERATION_MEMORY_SELECT } from "../../src/lib/federation-memory-attributes.ts";
import {
  startHarper,
  stopHarper,
  type HarperInstance,
  HARPER_STOP_BUDGET_MS,
} from "../helpers/harper-lifecycle";

const WORKTREE = process.cwd();
const AGENT = "exposure-3040-agent";
const SUB = "exposure-3040-subject";
const RECORD = "exposure-3040-record";
const CONTENT = "Expense policy: receipts are due within fourteen days of travel.";
const FIXED_CREATED = "2026-01-02T03:04:05.000Z";
const FIXED_REFLECT = "2026-02-03T04:05:06.000Z";
const ISSUER = "https://exposure-3040.flair.internal";
const RESOURCE = `${ISSUER}/mcp`;
const KID = "exposure-3040-key";

const FIVE = {
  meta: { seq: 1, processUUID: "00000000-0000-4000-8000-000000003040", sessionId: "sess-3040", hook: "Journal", trigger: "manual" },
  kind: "note",
  _originatorInstanceId: "instance-orig-3040",
  _syncedFrom: "instance-peer-3040",
  _syncedAt: "2026-01-05T06:07:08.000Z",
} as const;

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

const agent = mkAgent(AGENT);

function ed25519Header(method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

let harper: HarperInstance | undefined;

function basic(): string {
  return "Basic " + Buffer.from(`${harper!.admin.username}:${harper!.admin.password}`).toString("base64");
}

async function adminOp(op: Record<string, unknown>): Promise<Response> {
  return fetch(harper!.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(30_000),
  });
}

/** Overlay of the worktree whose memory.graphql lacks the five declarations. */
async function buildUndeclaredSchemaOverlay(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "flair-exposure-overlay-"));
  for (const entry of ["config.yaml", "dist", "node_modules", "package.json"]) {
    await symlink(join(WORKTREE, entry), join(dir, entry));
  }
  await mkdir(join(dir, "schemas"));
  for (const f of await readdir(join(WORKTREE, "schemas"))) {
    if (f !== "memory.graphql") {
      await symlink(join(WORKTREE, "schemas", f), join(dir, "schemas", f));
      continue;
    }
    const src = await readFile(join(WORKTREE, "schemas", f), "utf-8");
    const lines = src.split("\n");
    const start = lines.findIndex((l) => /^type Memory @table/.test(l));
    const end = lines.findIndex((l, i) => i > start && /^\}/.test(l));
    if (start < 0 || end < 0) throw new Error("overlay: the Memory type is missing from memory.graphql");
    const removed: string[] = [];
    const bareLines = lines.filter((line, i) => {
      if (i <= start || i >= end) return true;
      const m = /^  (meta|kind|_originatorInstanceId|_syncedFrom|_syncedAt):/.exec(line);
      if (!m) return true;
      removed.push(m[1]);
      return false;
    });
    if (removed.sort().join(",") !== ["_originatorInstanceId", "_syncedAt", "_syncedFrom", "kind", "meta"].join(",")) {
      throw new Error(`overlay: expected the five declarations in the Memory type, removed ${JSON.stringify(removed)}`);
    }
    await writeFile(join(dir, "schemas", f), bareLines.join("\n"));
  }
  return dir;
}

afterAll(async () => {
  if (harper) await stopHarper(harper).catch(() => {});
}, HARPER_STOP_BUDGET_MS);

async function jsonOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function mcp(token: string, method: string, params?: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper!.httpURL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) };
}

interface FeedEvent { id: string; type: string; value: any }

interface Feed {
  events: () => FeedEvent[];
  waitFor: (pred: (e: FeedEvent) => boolean, what: string, timeoutMs?: number) => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Subscribe to /FeedMemories (admin is unfiltered) and collect row events.
 * Resolves once the response headers arrive.
 */
async function openFeed(): Promise<Feed> {
  const res = await fetch(`${harper!.httpURL}/FeedMemories`, {
    headers: { Accept: "text/event-stream", Authorization: basic() },
    signal: AbortSignal.timeout(120_000),
  });
  expect(res.status, "admin FeedMemories subscription").toBe(200);
  let cancel = () => {};
  const parsed: FeedEvent[] = [];
  const pump = (async () => {
    try {
      if (!res.body) return;
      const reader = res.body.getReader();
      cancel = () => { void reader.cancel(); };
      const dec = new TextDecoder();
      let raw = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += dec.decode(value, { stream: true });
        let cut: number;
        while ((cut = raw.indexOf("\n\n")) >= 0) {
          const data = raw.slice(0, cut).split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          raw = raw.slice(cut + 2);
          if (!data) continue;
          try {
            const obj = JSON.parse(data);
            if (obj && typeof obj === "object" && "id" in obj) parsed.push({ id: String(obj.id), type: String(obj.type), value: obj.value });
          } catch { /* non-JSON frame */ }
        }
      }
    } catch { /* aborted by stop() */ }
  })();
  return {
    events: () => parsed.slice(),
    waitFor: async (pred, what, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (parsed.some(pred)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${what}; received: ${JSON.stringify(parsed.map((e) => [e.type, e.id]))}`);
    },
    stop: async () => { cancel(); await pump; },
  };
}

/** Restore the row to the one canonical stored state both boots capture from. */
async function resetRow(): Promise<void> {
  const update = await adminOp({
    operation: "update", database: "flair", table: "Memory",
    records: [{ id: RECORD, retrievalCount: 0, lastRetrieved: FIXED_CREATED, lastReflected: FIXED_REFLECT }],
  });
  expect(update.status, await update.clone().text()).toBe(200);
  const del = await adminOp({
    operation: "delete", database: "flair", table: "MemoryHitStat", ids: [RECORD],
  });
  expect(del.status, `hit stat delete -> ${del.status}`).toBe(200);
}

/** The stored row as the operations API sees it (the feed rewrite input). */
async function storedRow(): Promise<Record<string, unknown>> {
  const res = await adminOp({
    operation: "search_by_value", database: "flair", table: "Memory",
    search_attribute: "id", search_value: RECORD, get_attributes: ["*"],
  });
  const body: any = await res.json();
  const row = Array.isArray(body) ? body[0] : body;
  if (!row || row.id !== RECORD) throw new Error(`stored row read -> ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return row;
}

const FIVE_NAMES = Object.keys(FIVE);

/** This boot's `describe_table` entries for the five fields, as sorted [attribute, type] pairs. */
async function describedFive(): Promise<string[][]> {
  const res = await adminOp({ operation: "describe_table", database: "flair", table: "Memory" });
  expect(res.status, await res.clone().text()).toBe(200);
  const body: any = await res.json();
  expect(Array.isArray(body.attributes), JSON.stringify(body).slice(0, 300)).toBe(true);
  return body.attributes
    .filter((a: any) => FIVE_NAMES.includes(a.attribute))
    .map((a: any) => [a.attribute, a.type])
    .sort((x: string[], y: string[]) => (x[0] < y[0] ? -1 : 1));
}

async function captureExport(): Promise<unknown> {
  const out = join(harper!.installDir, `export-${Date.now().toString(36)}.json`);
  execFileSync("node", [
    join(WORKTREE, "dist", "cli.js"), "export", AGENT,
    "--url", harper!.httpURL,
    "--admin-pass", harper!.admin.password,
    "--output", out,
  ], { env: { PATH: process.env.PATH ?? "", HOME: join(harper!.installDir, "export-home"), NO_COLOR: "1" }, timeout: 60_000, stdio: "pipe" });
  const parsed: any = JSON.parse(await readFile(out, "utf-8"));
  await rm(out, { force: true });
  return parsed.memories;
}

/** The eight captured values, in a fixed order (for the export, its `memories` array). */
async function captureSurfaces(token: string): Promise<Record<string, unknown>> {
  const captured: Record<string, unknown> = {};
  const getHeaders = { Authorization: basic() };

  const get = await fetch(`${harper!.httpURL}/Memory/${encodeURIComponent(RECORD)}`, { headers: getHeaders, signal: AbortSignal.timeout(30_000) });
  captured.restGet = { status: get.status, body: await jsonOf(get) };

  const collection = await fetch(`${harper!.httpURL}/Memory/?agentId=${encodeURIComponent(AGENT)}`, { headers: getHeaders, signal: AbortSignal.timeout(30_000) });
  captured.restCollection = { status: collection.status, body: await jsonOf(collection) };

  // A GraphQL query that selects the seeded row. checkBoot requires an error
  // status on each boot, and the full response must be the same on both.
  const gql = await fetch(`${harper!.httpURL}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify({ query: `{ Memory(id: ${JSON.stringify(RECORD)}) { id meta kind _originatorInstanceId _syncedFrom _syncedAt } }` }),
    signal: AbortSignal.timeout(30_000),
  });
  captured.graphql = { status: gql.status, body: await gql.text() };

  captured.mcpGet = await mcp(token, "tools/call", { name: "memory_get", arguments: { id: RECORD } });

  captured.export = await captureExport();

  captured.mcpSearch = await mcp(token, "tools/call", { name: "memory_search", arguments: { query: CONTENT, limit: 5 } });

  const search = await fetch(`${harper!.httpURL}/SemanticSearch`, {
    method: "POST",
    headers: { Authorization: ed25519Header("POST", "/SemanticSearch"), "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: AGENT, q: CONTENT, limit: 5, scoring: "raw" }),
    signal: AbortSignal.timeout(60_000),
  });
  captured.semanticSearch = { status: search.status, body: await jsonOf(search) };

  // Sentinel pattern (feed-read-scope.test.ts): replay precedes live delivery,
  // so once a row written after subscribing arrives, the replay is complete.
  // Then one update resubmits the stored JSON value of the row, and the first
  // event for the row after that point is the one compared.
  const feed = await openFeed();
  try {
    const sentinel = `exposure-3040-sentinel-${randomUUID()}`;
    const wrote = await adminOp({
      operation: "insert", database: "flair", table: "Memory",
      records: [{ id: sentinel, agentId: "exposure-3040-sentinel-agent", content: "feed sentinel", durability: "ephemeral", visibility: "private", createdAt: FIXED_CREATED }],
    });
    expect(wrote.status, await wrote.clone().text()).toBe(200);
    await feed.waitFor((e) => e.id === sentinel, "the feed sentinel");
    const offset = feed.events().length;
    const rewrite = await adminOp({ operation: "update", database: "flair", table: "Memory", records: [await storedRow()] });
    expect(rewrite.status, await rewrite.clone().text()).toBe(200);
    await feed.waitFor(() => feed.events().slice(offset).some((e) => e.id === RECORD), "the rewrite event");
    captured.memoryFeed = feed.events().slice(offset).find((e) => e.id === RECORD)!.value;
  } finally {
    await feed.stop();
  }

  return captured;
}

/** The surfaces that return the five stored values; the search surfaces return rows without them. */
const CARRIES_FIVE: Record<string, boolean> = {
  restGet: true, restCollection: true, mcpGet: true, export: true, memoryFeed: true,
  mcpSearch: false, semanticSearch: false,
};

/**
 * One boot's per-surface checks on parsed rows: each surface answers; each
 * result array contains the seeded id exactly once, and each single-row
 * capture, including the selected feed event, has that id; each of the five
 * keys is returned with its stored value or not at all, as CARRIES_FIVE says.
 * MCP rows are read from `structuredContent`, which must equal the parsed
 * `content[0].text`.
 */
function checkBoot(captured: Record<string, any>, boot: string): void {
  for (const surface of ["restGet", "restCollection", "mcpGet", "mcpSearch", "semanticSearch"]) {
    expect(captured[surface].status, `${boot} ${surface} status`).toBe(200);
  }
  expect(captured.graphql.status, `${boot} graphql must be refused`).toBeGreaterThanOrEqual(400);
  const one = (rows: any[], surface: string): any => {
    expect(Array.isArray(rows), `${boot} ${surface} rows`).toBe(true);
    const hits = rows.filter((r) => r?.id === RECORD);
    expect(hits.length, `${boot} ${surface} rows with the seeded id`).toBe(1);
    return hits[0];
  };
  const mcpResult = (surface: string): any => {
    const result = captured[surface].body.result;
    expect(JSON.parse(result.content[0].text), `${boot} ${surface} content[0].text`).toEqual(result.structuredContent);
    return result.structuredContent;
  };
  const rows: Record<string, any> = {
    restGet: captured.restGet.body,
    restCollection: one(captured.restCollection.body, "restCollection"),
    mcpGet: mcpResult("mcpGet"),
    mcpSearch: one(mcpResult("mcpSearch").results, "mcpSearch"),
    semanticSearch: one(captured.semanticSearch.body.results, "semanticSearch"),
    export: one(captured.export, "export"),
    memoryFeed: captured.memoryFeed,
  };
  for (const [surface, carries] of Object.entries(CARRIES_FIVE)) {
    const row = rows[surface];
    expect(row?.id, `${boot} ${surface} row identity`).toBe(RECORD);
    for (const field of FIVE_NAMES) {
      if (carries) expect(row[field], `${boot} ${surface}.${field}`).toEqual((FIVE as Record<string, unknown>)[field]);
      else expect(Object.prototype.hasOwnProperty.call(row, field), `${boot} ${surface} returned ${field}`).toBe(false);
    }
  }
}

test("declaring the five fields keeps six captured values and the seeded row's fields on seven surfaces", async () => {
  const cli = join(WORKTREE, "dist", "cli.js");
  if (!existsSync(cli)) throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");

  const modelsDir = process.env.FLAIR_MODELS_DIR ?? join(WORKTREE, "models");
  if (!existsSync(modelsDir)) throw new Error(`no embedding model dir at ${modelsDir}; set FLAIR_MODELS_DIR`);

  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const serverEnv = {
    FLAIR_MODELS_DIR: modelsDir,
    FLAIR_MCP_OAUTH: "true",
    FLAIR_MCP_ISSUER: ISSUER,
    OAUTH_GITHUB_CLIENT_ID: "exposure-3040-client",
    OAUTH_GITHUB_CLIENT_SECRET: "exposure-3040-secret",
    OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
  };

  const installDir = await mkdtemp(join(tmpdir(), "flair-3040-data-"));
  const overlayDir = await buildUndeclaredSchemaOverlay();
  let before: Record<string, unknown> | undefined;
  let after: Record<string, unknown> | undefined;
  let describedBefore: unknown[] | undefined;
  let describedAfter: unknown[] | undefined;

  try {
    harper = await startHarper({ cwd: overlayDir, harperBinDir: WORKTREE, installDir, serverEnv });
    const http = new URL(harper.httpURL);
    const ops = new URL(harper.opsURL);
    for (const u of [http, ops]) {
      const port = Number(u.port);
      if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
        throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
      }
    }
    if (!harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
      throw new Error("refusing to run: not an instance this test started");
    }

    const keySeed = await adminOp({
      operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
      records: [{ kid: KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }],
    });
    expect(keySeed.status, await keySeed.clone().text()).toBe(200);

    const seededAgent = await adminOp({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: AGENT, name: AGENT, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: agent.publicKey, createdAt: FIXED_CREATED, updatedAt: FIXED_CREATED }],
    });
    expect(seededAgent.status, await seededAgent.clone().text()).toBe(200);

    const mapped = await adminOp({
      operation: "insert", database: "flair", table: "Credential",
      records: [{ id: `cred-${AGENT}`, principalId: AGENT, kind: "idp", label: "exposure 3040", status: "active", idpProvider: "exposure-3040-idp", idpSubject: SUB, createdAt: FIXED_CREATED, lastUsedAt: FIXED_CREATED }],
    });
    expect(mapped.status, await mapped.clone().text()).toBe(200);

    // Create the row through the signed write path; the five fields are added
    // afterwards by an operations-API update.
    const path = `/Memory/${encodeURIComponent(RECORD)}`;
    const put = await fetch(`${harper.httpURL}${path}`, {
      method: "PUT",
      headers: { Authorization: ed25519Header("PUT", path), "Content-Type": "application/json" },
      body: JSON.stringify({ id: RECORD, agentId: AGENT, content: CONTENT, durability: "permanent", createdAt: FIXED_CREATED }),
      signal: AbortSignal.timeout(30_000),
    });
    if (![200, 204].includes(put.status)) throw new Error(`seed PUT -> ${put.status}: ${(await put.text()).slice(0, 300)}`);

    const stamped = await adminOp({
      operation: "update", database: "flair", table: "Memory",
      records: [{ id: RECORD, ...FIVE }],
    });
    expect(stamped.status, await stamped.clone().text()).toBe(200);

    const token = await new SignJWT({ client_id: "exposure-3040-client", scope: "memory:read" })
      .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setSubject(SUB)
      .setIssuedAt()
      .setExpirationTime("30m")
      .sign(await importPKCS8(privateKey, "RS256"));

    await resetRow();
    before = await captureSurfaces(token);
    describedBefore = await describedFive();
    checkBoot(before, "boot 1");

    const stored: any = await jsonOf(await fetch(`${harper.httpURL}/Memory/${encodeURIComponent(RECORD)}`, { headers: { Authorization: basic() }, signal: AbortSignal.timeout(30_000) }));
    expect(stored.meta).toEqual(FIVE.meta);
    expect(stored.kind).toBe(FIVE.kind);
    expect(stored._originatorInstanceId).toBe(FIVE._originatorInstanceId);
    expect(stored._syncedFrom).toBe(FIVE._syncedFrom);
    expect(stored._syncedAt).toBe(FIVE._syncedAt);

    await stopHarper(harper, { keepInstallDir: true });

    harper = await startHarper({ cwd: WORKTREE, installDir, serverEnv });
    await resetRow();
    after = await captureSurfaces(token);
    describedAfter = await describedFive();
    checkBoot(after, "boot 2");

    const projected = await adminOp({
      operation: "search_by_conditions", database: "flair", table: "Memory", operator: "and",
      conditions: [{ search_attribute: "id", search_type: "equals", search_value: RECORD }],
      get_attributes: [...FEDERATION_MEMORY_SELECT],
    });
    expect(projected.status, await projected.clone().text()).toBe(200);
    const projectedRows: any = await projected.json();
    expect(Array.isArray(projectedRows), JSON.stringify(projectedRows)).toBe(true);
    const projectedRow = projectedRows.find((r: any) => r.id === RECORD);
    if (!projectedRow) throw new Error(`the federation projection returned no row for ${RECORD}`);
    expect(projectedRow.meta).toEqual(FIVE.meta);
    expect(projectedRow.kind).toBe(FIVE.kind);
    expect(projectedRow._originatorInstanceId).toBe(FIVE._originatorInstanceId);
    expect(projectedRow._syncedFrom).toBe(FIVE._syncedFrom);
    expect(projectedRow._syncedAt).toBe(FIVE._syncedAt);
  } finally {
    if (harper) await stopHarper(harper, { keepInstallDir: true }).catch(() => {});
    await rm(installDir, { recursive: true, force: true, maxRetries: 4 });
    await rm(overlayDir, { recursive: true, force: true, maxRetries: 4 });
  }
  expect(describedBefore, "boot 1 describe_table lists none of the five").toEqual([]);
  expect(describedAfter, "boot 2 describe_table lists the five").toEqual([
    ["_originatorInstanceId", "String"], ["_syncedAt", "String"], ["_syncedFrom", "String"], ["kind", "String"], ["meta", "Any"],
  ]);

  // The search surfaces are checked per boot only (checkBoot): SemanticSearch
  // returns committed hit statistics and records its own hit asynchronously,
  // so a search can show an earlier search's `retrievalCount` and
  // `lastRetrieved`, and those depend on when that write lands.
  for (const surface of ["restGet", "restCollection", "graphql", "mcpGet", "export", "memoryFeed"]) {
    expect(after![surface], `${surface} changed when the fields were declared`).toEqual(before![surface]);
  }
}, 900_000);
