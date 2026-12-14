/**
 * flair#3391 — HealthDetail computes its Memory stats in one streaming pass.
 *
 * T1 runs a request over a fixed corpus and compares the response with
 * test/fixtures/healthdetail-3391.json; both are read with the process-owned
 * pid, uptimeSeconds, version and buildCommit fields removed.
 * T2 measures retained heap for one request over a corpus whose Memory rows
 * each carry a 768-value embedding.
 * T3 runs three concurrent requests over that corpus and compares each with a
 * serial result.
 * T4 checks the per-agent table and the unregistered-author list for an admin
 * and for a non-admin caller.
 * Run in its own process because module mocks are process-global.
 */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";

const NOW = Date.parse("2026-12-14T00:00:00Z");
const HOME = "/fixture/flair-3391";
const LOG = HOME + "/.flair/logs/rem-nightly.jsonl";
const FIXTURE = new URL("../fixtures/healthdetail-3391.json", import.meta.url).pathname;

const rows: Array<Record<string, unknown>> = [];
const memorySearches: unknown[] = [];
let authResult: { kind: "internal" } | { kind: "agent"; agentId: string; isAdmin: boolean } = { kind: "internal" };

/** Yields each fixture row with only the fields the caller selected. */
function projectRow(row: Record<string, unknown>, options?: unknown): Record<string, unknown> {
  const select = (options as { select?: string[] } | undefined)?.select;
  if (!select) return row;
  const projected: Record<string, unknown> = {};
  for (const field of select) {
    if (field in row) projected[field] = row[field];
  }
  return projected;
}

let memorySource: (options?: unknown) => AsyncIterable<Record<string, unknown>> = async function* (options?: unknown) {
  for (const row of rows) yield projectRow(row, options);
};

function absent(): never {
  throw Object.assign(new Error("fixture path absent"), { code: "ENOENT" });
}

mock.module("node:os", () => ({
  homedir: () => HOME,
  hostname: () => "fixture",
  platform: () => "linux",
}));
mock.module("node:fs", () => ({
  existsSync: () => false,
  readFileSync: absent,
  promises: {
    stat: async () => absent(),
    open: async () => absent(),
    readFile: async () => absent(),
    readdir: async () => absent(),
  },
}));
mock.module("harper", () => ({
  Resource: class {},
  databases: { flair: {
    Memory: {
      search: (options?: unknown) => {
        memorySearches.push(options);
        return memorySource(options);
      },
    },
    Agent: { search: () => agentSource() },
    Relationship: { search: async function* () {} },
    Soul: { search: async function* () {} },
    MemoryCandidate: { search: async function* () {} },
    Peer: { search: async function* () {} },
    PairingToken: { search: async function* () {} },
  } },
  server: {},
  logger: { warn: () => {} },
}));
mock.module("../../resources/agent-auth.js", () => ({
  allowVerified: async () => true,
  annotatedCallerIsAdmin: async () => false,
  resolveAgentAuth: async () => authResult,
}));
mock.module("../../resources/build-info.js", () => ({ resolveBuildInfo: () => null }));
mock.module("../../resources/migrations/status.js", () => ({
  getMigrationStatusSnapshot: () => { throw new Error("no migration fixture"); },
}));
mock.module("../../resources/migrations/data-dir.js", () => ({
  resolveMigrationDataDirForRead: () => HOME + "/data",
}));
mock.module("../../resources/dedup-cluster.js", () => ({ REM_DEDUP_STATS_PATH: HOME + "/dedup" }));
mock.module("../../resources/bm25.js", () => ({
  hybridEnabled: () => false, retrievalMode: () => "vector",
}));
mock.module("../../resources/bm25-index-service.js", () => ({
  bm25IndexEnabled: () => false,
  bm25IndexInRetrievalPath: () => false,
  bm25IndexStatus: () => ({}),
  noteMemoryUpsert: () => {}, noteMemoryDelete: () => {},
}));
mock.module("../../resources/embedding-space-guard.js", () => ({
  normalizeStamp: (s: string) => s,
  spaceGuardState: () => ({ state: "uniform", reason: null }),
}));
mock.module("../../resources/embeddings-provider.js", () => ({ getModelId: () => "fixture-model" }));
mock.module("../../resources/mcp-oauth-env-guard.js", () => ({
  mcpOAuthProviderReadiness: () => ({ credentialsPresent: false, redirectPresent: false }),
}));
mock.module("../../resources/migrations/stamp-outstanding.js", () => ({
  describeStampOutstanding: () => ({ outstanding: false }), EMBEDDING_STAMP_ID: "fixture",
}));
mock.module("../../resources/search-readiness.js", () => ({
  buildPublicHealthBody: () => ({ ok: true }),
  resolveSearchReadiness: () => ({ searchReady: true, status: 200 }),
}));
mock.module("../../resources/embed-gpu.js", () => ({
  withEmbedGpuHealth: (body: object) => ({ ...body, embedding: {} }),
  embedGpuStatusNotice: () => null,
}));
mock.module("../../resources/federation-peer-liveness.js", () => ({
  classifyPeerLiveness: () => "disconnected",
  federationPeersAllDisconnectedWarning: () => null,
  PEER_LIVENESS_MEASURED_BY: "fixture",
  summarizePeerLiveness: () => ({}),
}));
mock.module("../../src/lib/instance-identity-row.js", () => ({
  decideInstanceAnswer: () => ({ kind: "absent" }), INSTANCE_ROW_PRUNE_REMEDY: "fixture",
}));
mock.module("../../resources/Federation.js", () => ({ readAllInstanceRows: async () => [] }));
mock.module("../../src/rem/scheduler.js", () => ({ queryActiveStateAsync: async () => false }));
mock.module("../../src/lib/auth-resolve.js", () => ({
  ApiHttpError: class ApiHttpError extends Error {},
  resolveAdminUser: () => "fixture",
  envAdminPass: () => undefined,
}));
mock.module("../../src/lib/instance-credential-send.js", () => ({
  instanceRestRequest: async () => { throw new Error("fixture: not used by this test"); },
  SignedFallbackOtherAgent: class extends Error {},
}));
mock.module("../../src/version-check.js", () => ({
  checkVersion: async () => ({}), formatVersionNudge: () => null, FLAIR_PKG_NAME: "fixture",
}));
mock.module("../../src/lib/npm-registry.js", () => ({
  resolveRegistryNotice: async () => ({}),
}));

const { HealthDetail } = await import("../../resources/health.ts");

beforeEach(() => {
  rows.length = 0;
  memorySearches.length = 0;
  authResult = { kind: "internal" };
  memorySource = async function* (options?: unknown) {
    for (const row of rows) yield projectRow(row, options);
  };
  setSystemTime(NOW);
});
afterEach(() => {
  mock.restore();
  setSystemTime();
});

/** The response minus the fields the running process owns. */
function stableResponse(detail: Record<string, unknown>): string {
  const copy = structuredClone(detail) as Record<string, unknown>;
  delete copy.pid;
  delete copy.uptimeSeconds;
  delete copy.version;
  delete copy.buildCommit;
  return JSON.stringify(copy);
}

const AGENTS = [{ id: "agent-a" }, { id: "agent-b" }];
const FIXTURE_ROWS = [
  { id: "m1", agentId: "agent-a", embeddingModel: "model-x", createdAt: "2026-12-01T00:00:00Z", validTo: "2027-01-01T00:00:00Z", durability: "permanent", usageCount: 2 },
  { id: "m2", agentId: "agent-a", embeddingModel: "hash-512d", createdAt: "2026-12-13T23:00:00Z", validTo: "2020-01-01T00:00:00Z", durability: "ephemeral", usageCount: 5 },
  { id: "m3", agentId: "agent-b", createdAt: "2026-12-10T00:00:00Z", archived: true, validTo: "2020-01-01T00:00:00Z", usageCount: 1 },
  { id: "m4", agentId: "agent-c", embeddingModel: "model-x", createdAt: "2026-12-13T00:00:00Z", durability: "persistent" },
  { id: "m5", createdAt: "2026-11-01T00:00:00Z" },
  { id: "m6", agentId: "agent-b", embeddingModel: "model-x", createdAt: "2026-12-13T23:00:00Z", durability: "standard" },
];

let agentSource: () => AsyncIterable<Record<string, unknown>> = async function* () {};

async function fixtureResponse(): Promise<Record<string, unknown>> {
  rows.push(...FIXTURE_ROWS);
  const agentRows = AGENTS;
  agentSource = async function* () { yield* agentRows; };
  return await new HealthDetail().get();
}

test("T1: the response matches the pre-change fixture byte for byte", async () => {
  if (process.env.WRITE_FIXTURE === "1") {
    const detail = await fixtureResponse();
    await Bun.write(FIXTURE, stableResponse(detail) + "\n");
    return;
  }
  const expected = await Bun.file(FIXTURE).text();
  const detail = await fixtureResponse();
  expect(stableResponse(detail) + "\n").toBe(expected);
  expect(memorySearches).toEqual([
    { select: ["embeddingModel", "agentId", "createdAt", "validTo", "durability", "archived", "usageCount"] },
  ]);
}, 20_000);

const N = 40_000;
const EMBEDDING_VALUES = 768;
const IN_PASS_BOUND_BYTES = 64 * 1024 * 1024;

/**
 * Yields N rows one at a time; each row's 768-value embedding is allocated for
 * the yield and dropped by the loop, so the corpus itself retains nothing.
 * The values are fractional JavaScript numbers, so the rows carry a large
 * retained heap for the pass to avoid keeping.
 */
type HeapCounter = { produced: number; heapAtEnd?: number };

function embeddedSource(counter?: HeapCounter): () => AsyncIterable<Record<string, unknown>> {
  return async function* () {
    for (let i = 0; i < N; i++) {
      if (counter) counter.produced++;
      const embedding = new Array<number>(EMBEDDING_VALUES);
      for (let j = 0; j < EMBEDDING_VALUES; j++) embedding[j] = (i + j) / 7;
      yield {
        id: "m" + i,
        agentId: "agent-" + (i % 4),
        embeddingModel: "model-x",
        createdAt: new Date(NOW - (N - i) * 60_000).toISOString(),
        durability: "standard",
        archived: false,
        usageCount: 1,
        embedding,
      };
    }
    // Retained heap at iterator exhaustion, before the terminal next()
    // resolves; not peak heap.
    if (counter) counter.heapAtEnd = retainedHeap();
  };
}

function retainedHeap(): number {
  Bun.gc(true);
  return process.memoryUsage().heapUsed;
}

test("T2: one request keeps in-pass heap growth under the bound on a large embedded corpus", async () => {
  const counter: HeapCounter = { produced: 0 };
  memorySource = embeddedSource(counter);
  agentSource = async function* () { yield* AGENTS; };
  const before = retainedHeap();
  const detail = await new HealthDetail().get();
  const heapAtEnd = counter.heapAtEnd;
  expect(heapAtEnd).toBeDefined();
  if (heapAtEnd === undefined) throw new Error("heap sample missing");
  expect(Number.isFinite(heapAtEnd)).toBe(true);
  const inPass = heapAtEnd - before;
  console.log(`T2 in-pass heap growth: ${inPass} bytes (bound ${IN_PASS_BOUND_BYTES})`);
  expect(counter.produced).toBe(N);
  expect((detail.memories as Record<string, unknown>).total).toBe(N);
  expect(inPass).toBeLessThan(IN_PASS_BOUND_BYTES);
}, 30_000);

const GENERATED_AGENTS: Array<{ id: string }> = [0, 1, 2, 3].map((i) => ({ id: "agent-" + i }));

function generatedAgentSource(): () => AsyncIterable<Record<string, unknown>> {
  return async function* () { yield* GENERATED_AGENTS; };
}

test("T3: three concurrent requests return the serial stats and the corpus counts", async () => {
  memorySource = embeddedSource();
  agentSource = generatedAgentSource();
  const serial = await new HealthDetail().get();

  memorySource = embeddedSource();
  const results = await Promise.all([
    new HealthDetail().get(),
    new HealthDetail().get(),
    new HealthDetail().get(),
  ]);

  const perAgentCount = N / GENERATED_AGENTS.length;
  const expected = stableResponse(serial);
  for (const result of results) {
    expect(stableResponse(result)).toBe(expected);
  }
  for (const result of [serial, ...results]) {
    expect(result.ok).toBe(true);
    const memories = result.memories as Record<string, unknown>;
    expect(memories.total).toBe(N);
    expect(memories.withEmbeddings).toBe(N);
    expect(memories.hashFallback).toBe(0);
    const perAgent = (result.agents as Record<string, unknown>).perAgent as Array<Record<string, unknown>>;
    expect(perAgent.map((r) => r.id)).toEqual(GENERATED_AGENTS.map((a) => a.id));
    for (const row of perAgent) {
      expect(row.memoryCount).toBe(perAgentCount);
      expect(row.usageCount).toBe(perAgentCount);
    }
  }
}, 30_000);

test("T4: per-agent rows and unregistered authors keep exact values and order", async () => {
  rows.push(
    { agentId: "agent-b", embeddingModel: "model-x", createdAt: "2026-12-10T00:00:00Z", durability: "permanent", usageCount: 3 },
    { agentId: "agent-b", embeddingModel: "hash-512d", createdAt: "2026-12-13T00:00:00Z", durability: "standard", usageCount: 1 },
    { agentId: "agent-y", createdAt: "2026-12-01T00:00:00Z" },
    { agentId: "agent-x", createdAt: "2026-12-02T00:00:00Z" },
  );
  agentSource = async function* () { yield* AGENTS; };

  const adminDetail = await new HealthDetail().get();
  const adminAgents = adminDetail.agents as Record<string, unknown>;
  expect(adminAgents.count).toBe(2);
  expect((adminAgents.perAgent as Array<Record<string, unknown>>).map((r) => r.id)).toEqual(["agent-b", "agent-a"]);
  expect((adminAgents.perAgent as Array<Record<string, unknown>>)[0]).toMatchObject({
    memoryCount: 2, usageCount: 4, hashFallback: 1, writes24h: 1, lastWriteAt: "2026-12-13T00:00:00Z",
  });
  expect((adminAgents.perAgent as Array<Record<string, unknown>>)[1]).toMatchObject({
    memoryCount: 0, usageCount: 0, hashFallback: 0, writes24h: 0, lastWriteAt: null,
  });
  expect(adminAgents.unregisteredMemoryAuthors).toEqual([
    { id: "agent-y", memoryCount: 1 },
    { id: "agent-x", memoryCount: 1 },
  ]);

  authResult = { kind: "agent", agentId: "agent-a", isAdmin: false };
  const nonAdminDetail = await new HealthDetail().get();
  const nonAdminAgents = nonAdminDetail.agents as Record<string, unknown>;
  expect(nonAdminAgents.names).toBeUndefined();
  expect(nonAdminAgents.unregisteredMemoryAuthors).toBeUndefined();
  expect((nonAdminAgents.perAgent as Array<Record<string, unknown>>).map((r) => r.id)).toEqual(["agent-b", "agent-a"]);
  expect((nonAdminAgents.perAgent as Array<Record<string, unknown>>)[0]).toMatchObject({ memoryCount: 2, usageCount: 4 });
}, 20_000);

test("T5: latest-write fields ignore malformed timestamps and keep the first equal instant", async () => {
  agentSource = async function* () { yield* AGENTS; };
  const run = async (createdAts: string[]) => {
    rows.length = 0;
    for (const createdAt of createdAts) rows.push({ agentId: "agent-a", createdAt });
    const detail = await new HealthDetail().get();
    const row = (detail.agents as any).perAgent[0];
    return { lastWrite: detail.lastWrite, lastWriteAt: row.lastWriteAt, writes24h: row.writes24h };
  };

  expect(await run(["not-a-date", "2026-12-13T05:00:00Z"])).toEqual({
    lastWrite: "2026-12-13T05:00:00Z", lastWriteAt: "2026-12-13T05:00:00Z", writes24h: 1,
  });
  expect(await run(["2026-12-13T01:00:00Z", "not-a-date", "2026-12-13T02:00:00Z"])).toEqual({
    lastWrite: "2026-12-13T02:00:00Z", lastWriteAt: "2026-12-13T02:00:00Z", writes24h: 2,
  });
  expect(await run(["not-a-date", "also-not-a-date"])).toEqual({
    lastWrite: undefined, lastWriteAt: null, writes24h: 0,
  });
  expect(await run([
    "2026-12-13T10:00:00Z", "2026-12-13T22:00:00Z", "2026-12-13T15:00:00Z", "2026-12-13T01:00:00Z",
  ])).toEqual({ lastWrite: "2026-12-13T22:00:00Z", lastWriteAt: "2026-12-13T22:00:00Z", writes24h: 4 });
  expect(await run(["2026-12-13T10:00:00Z", "2026-12-13T11:00:00+01:00"])).toEqual({
    lastWrite: "2026-12-13T10:00:00Z", lastWriteAt: "2026-12-13T10:00:00Z", writes24h: 2,
  });
}, 20_000);
