/**
 * flair#3391 — HealthDetail computes its Memory stats in one streaming pass.
 *
 * All runtime I/O is mocked; no Harper, HOME files, network or service manager.
 * Run in its own process because module mocks are process-global.
 *
 * T1 compares the full response (minus the process-owned pid/uptime/version
 * fields) with the fixture generated from the pre-change resource.
 * T2 measures retained heap for one request over a corpus whose Memory rows
 * each carry a 768-value embedding.
 * T3 runs three concurrent requests over that corpus and compares their stats.
 */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";

const NOW = Date.parse("2026-12-14T00:00:00Z");
const HOME = "/fixture/flair-3391";
const LOG = HOME + "/.flair/logs/rem-nightly.jsonl";
const FIXTURE = new URL("../fixtures/healthdetail-3391.json", import.meta.url).pathname;

const rows: Array<Record<string, unknown>> = [];
let memorySource: (options?: unknown) => AsyncIterable<Record<string, unknown>> = async function* () {
  yield* rows;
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
      search: (options?: unknown) => memorySource(options),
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
  resolveAgentAuth: async () => ({ kind: "internal" }),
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
  memorySource = async function* () { yield* rows; };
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
  const detail = await fixtureResponse();
  const json = stableResponse(detail);
  if (process.env.WRITE_FIXTURE === "1") {
    await Bun.write(FIXTURE, json + "\n");
  }
  expect(await Bun.file(FIXTURE).text()).toBe(json + "\n");
}, 20_000);

const N = 40_000;
const EMBEDDING_VALUES = 768;
const IN_PASS_BOUND_BYTES = 64 * 1024 * 1024;

/**
 * Yields N rows one at a time; each row's 768-value embedding is allocated for
 * the yield and dropped by the loop, so the corpus itself retains nothing.
 * The values are fractional to make the array a double array (8 bytes/value),
 * as an embedding row in the store is.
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
    // The consumer's loop has not resumed from the last next() yet, so any
    // row the pass retained is still live here.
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
  const inPass = (counter.heapAtEnd ?? 0) - before;
  console.log(`T2 in-pass heap growth: ${inPass} bytes (bound ${IN_PASS_BOUND_BYTES})`);
  expect(counter.produced).toBe(N);
  expect((detail.memories as Record<string, unknown>).total).toBe(N);
  expect(inPass).toBeLessThan(IN_PASS_BOUND_BYTES);
}, 30_000);

test("T3: three concurrent requests over the same corpus return equal stats", async () => {
  memorySource = embeddedSource();
  agentSource = async function* () { yield* AGENTS; };
  const results = await Promise.all([
    new HealthDetail().get(),
    new HealthDetail().get(),
    new HealthDetail().get(),
  ]);
  for (const result of results) {
    expect(result.ok).toBe(true);
    expect((result.memories as Record<string, unknown>).total).toBe(N);
  }
  const memories = JSON.stringify(results[0].memories);
  const agents = JSON.stringify(results[0].agents);
  for (const result of results.slice(1)) {
    expect(JSON.stringify(result.memories)).toBe(memories);
    expect(JSON.stringify(result.agents)).toBe(agents);
  }
}, 30_000);
