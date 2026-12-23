/**
 * flair#3405 slice 1 — trace legs and the trace's abstained/guarded flags,
 * driven through the shipped retrieval core and SemanticSearch.post().
 *
 * unit-isolated because the `harper` module and the embeddings provider are
 * mocked process-wide (flair#691). The real-Harper path lives in
 * test/integration/search-trace-3405.test.ts; These fixtures exercise vector
 * retrieval, a positive abstention verdict and a non-uniform embedding-space
 * verdict.
 */
import { afterEach, describe, expect, it, mock } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetSearchTraceForTests,
  _searchTracePathsForTests,
  _searchTraceStatsForTests,
  QUERY_TEXT_MAX_CHARS,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_KEY_FILE,
  SEARCH_TRACE_MARKER,
} from "../../resources/search-trace";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
process.env.FLAIR_BM25_INDEX = "false";
delete process.env.FLAIR_HYBRID_RETRIEVAL;
delete process.env.FLAIR_RETRIEVAL_MODE;
delete process.env.FLAIR_SEARCH_TRACE;

let embeddingInputs: string[] = [];

mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async (text: string) => {
    embeddingInputs.push(String(text));
    return null;
  },
  getMode: () => "none",
  getModelId: () => "mock-embedding-model",
  EMBEDDING_ENGINE: "gguf",
}));

function matchesCondition(record: any, cond: any): boolean {
  if (cond.operator && Array.isArray(cond.conditions)) {
    const results = cond.conditions.map((c: any) => matchesCondition(record, c));
    return cond.operator === "or" ? results.some(Boolean) : results.every(Boolean);
  }
  const value = record[cond.attribute];
  if (cond.comparator === "equals") return value === cond.value;
  if (cond.comparator === "not_equal") return value !== cond.value;
  return true;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

let memoryStore: Map<string, any> = new Map();
let pointerStore: Map<string, any> = new Map();
let memoryGrants: any[] = [];
// Per-leg fixtures: ids hidden from the vector leg, and the updatedAt the
// lexical corpus scan reports for an id (a later version than the stored row).
let vectorHidden: Set<string> = new Set();
let lexicalUpdatedAt: Map<string, string> = new Map();

function memorySearchGen(query: any) {
  const conditions = Array.isArray(query) ? query : Array.isArray(query?.conditions) ? query.conditions : [];
  const vectorLeg = query?.sort?.attribute === "embedding";
  let records = Array.from(memoryStore.values())
    .filter((r) => !vectorLeg || !vectorHidden.has(r.id))
    .map((r) => (!vectorLeg && lexicalUpdatedAt.has(r.id) ? { ...r, updatedAt: lexicalUpdatedAt.get(r.id) } : r));
  for (const cond of conditions) records = records.filter((r) => matchesCondition(r, cond));

  if (query?.sort?.attribute === "embedding") {
    const target = query.sort.target as number[];
    const scored = records
      .map((r) => ({ r, d: 1 - cosine(target, Array.isArray(r.embedding) ? r.embedding : []) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, query.limit ?? records.length);
    const singleton = records.length === 1;
    async function* gen() {
      for (const { r, d } of scored) {
        const { embedding, ...rest } = r;
        yield singleton ? { ...rest } : { ...rest, $distance: d };
      }
    }
    return gen();
  }

  async function* gen() {
    for (const r of records) {
      const { embedding, ...rest } = r;
      yield rest;
    }
  }
  return gen();
}

const databasesMock = {
  flair: {
    Memory: {
      search: (query: any) => memorySearchGen(query),
      get: async (id: any) => memoryStore.get(typeof id === "string" ? id : id?.id) ?? null,
      put: async (content: any) => {
        memoryStore.set(content.id, { ...content });
        return { ...content };
      },
      // Keep the bm25 index's change feed open so its build completes.
      subscribe: () => ({
        [Symbol.asyncIterator]() {
          return { next: () => new Promise<any>(() => {}) };
        },
      }),
    },
    MemoryGrant: {
      search: (query: any) => {
        const conditions = Array.isArray(query?.conditions) ? query.conditions : [];
        let grants = memoryGrants.slice();
        for (const cond of conditions) grants = grants.filter((g) => matchesCondition(g, cond));
        async function* gen() {
          for (const g of grants) yield g;
        }
        return gen();
      },
    },
    Agent: { get: async () => null, search: async () => [] },
    MemoryHostSource: {
      search: (query: any) => {
        const conds = Array.isArray(query?.conditions) ? query.conditions : [];
        const op = query?.operator || "and";
        let rows = Array.from(pointerStore.values());
        if (conds.length > 0) {
          rows = rows.filter((r) => {
            const rs = conds.map((c: any) => matchesCondition(r, c));
            return op === "or" ? rs.some(Boolean) : rs.every(Boolean);
          });
        }
        async function* gen() {
          for (const r of rows) yield r;
        }
        return gen();
      },
    },
  },
};

mock.module("harper", () => ({ databases: databasesMock, Resource: class {} }));

const { retrieveCandidates } = await import("../../resources/semantic-retrieval-core.ts");
const { SemanticSearch } = await import("../../resources/SemanticSearch.ts");
const { __resetBm25IndexForTests } = await import("../../resources/bm25-index-service.ts");
const { _resetGuardForTests, embeddingSpaceVerdict, spaceGuardState } = await import("../../resources/embedding-space-guard.ts");
const { resetLiveHitTracker } = await import("../../resources/hit-tracking.ts");

const AGENT = "agent-a";
const CURRENT = "mock-embedding-model";

function record(id: string, content: string, embedding: number[], updatedAt: string, stamp: string | null = CURRENT) {
  return {
    id,
    agentId: AGENT,
    content,
    embedding,
    embeddingModel: stamp,
    durability: "standard",
    createdAt: updatedAt,
    updatedAt,
  };
}

let traceRoot: string | undefined;

function enableTrace(): void {
  traceRoot = mkdtempSync(join(tmpdir(), "flair-trace-branches-"));
  writeFileSync(join(traceRoot, SEARCH_TRACE_MARKER), "");
  process.env.ROOTPATH = traceRoot;
  process.env.FLAIR_SEARCH_TRACE = "1";
  _resetSearchTraceForTests();
}

function makeSearch(request: any) {
  const resource: any = new (SemanticSearch as any)();
  resource.getContext = () => ({ request });
  return resource;
}

async function waitForTraceLine(timeoutMs = 3000): Promise<any> {
  const paths = _searchTracePathsForTests();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const lines = readFileSync(paths.linePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const real = lines.filter((line) => line.kind === undefined);
      if (real.length > 0) return real[real.length - 1];
    } catch {
      // No usable line was obtained on this attempt.
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no usable trace line was read");
}

/** Complete trace lines and query entries in this worker's files. */
function traceLines(): any[] {
  try {
    const text = readFileSync(_searchTracePathsForTests().linePath, "utf8");
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function queryEntries(): any[] {
  try {
    const text = readFileSync(_searchTracePathsForTests().queryPath, "utf8");
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function reset() {
  memoryStore = new Map();
  pointerStore = new Map();
  memoryGrants = [];
  vectorHidden = new Set();
  lexicalUpdatedAt = new Map();
  embeddingInputs = [];
}

afterEach(() => {
  process.env.FLAIR_BM25_INDEX = "false";
  __resetBm25IndexForTests();
  _resetSearchTraceForTests();
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
  if (traceRoot) {
    rmSync(traceRoot, { recursive: true, force: true });
    traceRoot = undefined;
  }
});

describe("flair#3405 — trace legs from the retrieval core", () => {
  it("a hybrid search records the vector, BM25 and fused legs with each record's stored updatedAt", async () => {
    reset();
    const A = "2026-02-01T00:00:00.000Z";
    const B = "2026-02-02T00:00:00.000Z";
    const C = "2026-02-03T00:00:00.000Z";
    memoryStore.set("mem-a", record("mem-a", "alpha shared launch memo", [1, 0, 0, 0], A));
    memoryStore.set("mem-b", record("mem-b", "beta filtered candidate", [0, 1, 0, 0], B));
    memoryStore.set("mem-c", record("mem-c", "alpha shared launch memo", [0, 0, 1, 0], C));

    let legs: any;
    await retrieveCandidates({
      queryEmbedding: [1, 0, 0, 0],
      q: "alpha shared launch memo",
      conditions: [
        { attribute: "agentId", comparator: "equals", value: AGENT },
        { attribute: "archived", comparator: "not_equal", value: true },
      ],
      limit: 10,
      scoring: "raw",
      minScore: 0,
      agentId: AGENT,
      mode: "hybrid",
      onTraceLegs: (next: any) => { legs = next; },
    } as any);

    expect(legs.vector).toEqual([
      { id: "mem-a", updatedAt: A },
      { id: "mem-b", updatedAt: B },
      { id: "mem-c", updatedAt: C },
    ]);
    expect(legs.bm25).toEqual([
      { id: "mem-a", updatedAt: A },
      { id: "mem-c", updatedAt: C },
    ]);
    expect(legs.fused).toEqual([
      { id: "mem-a", updatedAt: A },
      { id: "mem-c", updatedAt: C },
      { id: "mem-b", updatedAt: B },
    ]);
  });
});

describe("flair#3405 — trace flags on the abstained and guarded branches", () => {
  it("an abstaining search writes a line with returned [] and abstained true", async () => {
    reset();
    memoryStore.set("mem-low", record("mem-low", "unrelated wording", [0, 1, 0, 0], "2026-03-01T00:00:00.000Z"));
    enableTrace();

    const res: any = await makeSearch({ tpsAgent: AGENT }).post({
      q: "alpha launch", queryEmbedding: [1, 0, 0, 0], abstain: true, limit: 5,
    });
    expect(res.abstained).toBe(true);
    expect(res.results).toEqual([]);

    const line = await waitForTraceLine();
    expect(line.returned).toEqual([]);
    expect(line.abstained).toBe(true);
    expect(line.guarded).toBe(false);
  });

  it("a search under a non-uniform embedding-space verdict writes a line with guarded true", async () => {
    reset();
    memoryStore.set("mem-foreign", record("mem-foreign", "alpha launch", [1, 0, 0, 0], "2026-03-02T00:00:00.000Z", "other-model"));
    _resetGuardForTests();
    await embeddingSpaceVerdict();
    const deadline = Date.now() + 2000;
    while (spaceGuardState().state === "unverified" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(spaceGuardState().state).not.toBe("unverified");

    enableTrace();
    const res: any = await makeSearch({ tpsAgent: AGENT }).post({
      q: "alpha launch", queryEmbedding: [1, 0, 0, 0], limit: 5,
    });
    expect(String(res._warning ?? "")).toContain("semantic search unavailable");

    const line = await waitForTraceLine();
    expect(line.guarded).toBe(true);
    expect(line.abstained).toBe(false);
  });
});

function listTraceDir(): string[] | null {
  if (!traceRoot) return null;
  try {
    return readdirSync(join(traceRoot, SEARCH_TRACE_DIR));
  } catch {
    return null;
  }
}

/** Tracing enabled or disabled, with the marker present in both cases. */
function setupTrace(enable: boolean): void {
  if (traceRoot) {
    rmSync(traceRoot, { recursive: true, force: true });
    traceRoot = undefined;
  }
  traceRoot = mkdtempSync(join(tmpdir(), "flair-trace-branches-"));
  writeFileSync(join(traceRoot, SEARCH_TRACE_MARKER), "");
  process.env.ROOTPATH = traceRoot;
  if (enable) process.env.FLAIR_SEARCH_TRACE = "1";
  else delete process.env.FLAIR_SEARCH_TRACE;
  _resetSearchTraceForTests();
}

type Outcome = { kind: "response"; status: number; body: any } | { kind: "threw" };

/** The on/off runs must agree; `pending` is read before either run is reset. */
type MeasuredOutcome = Outcome & { pending: number };

async function searchOutcome(enable: boolean, body: any, seed = true): Promise<MeasuredOutcome> {
  reset();
  resetLiveHitTracker();
  if (seed) memoryStore.set("mem-a", record("mem-a", "alpha shared launch memo", [1, 0, 0, 0], "2026-02-01T00:00:00.000Z"));
  setupTrace(enable);
  try {
    const value = await makeSearch({ tpsAgent: AGENT }).post(body);
    return { kind: "response", status: 200 /* synthetic for every non-throwing call */, body: value, pending: _searchTraceStatsForTests().pending };
  } catch {
    return { kind: "threw", pending: _searchTraceStatsForTests().pending };
  }
}

describe("flair#3405 — trace-on and trace-off query fixture outcomes", () => {
  it("compares zero, false, non-convertible and explain query outcomes", async () => {
    const weird: any = Object.create(null);
    const since = "2020-01-01T00:00:00.000Z";

    // Retrieval treats a falsy q as absent; the trace must too.
    for (const absent of [0, false]) {
      const off = await searchOutcome(false, { q: absent, limit: 5 });
      const on = await searchOutcome(true, { q: absent, limit: 5 });
      // Read before the next run resets the writer: a queued entry means the
      // trace accepted a query retrieval treats as absent.
      expect(on.pending).toBe(0);
      expect(off.kind).toBe("response");
      expect(on).toEqual(off);
      expect(off.kind === "response" && off.body.results.map((r: any) => r.id)).toEqual(["mem-a"]);
      expect(listTraceDir()).toBeNull();
    }

    // This hybrid fixture compares the outcome kind when conversion fails. Trace
    // preparation catches its own conversion error.
    const plainOff = await searchOutcome(false, { q: weird, since, limit: 5 });
    const plainOn = await searchOutcome(true, { q: weird, since, limit: 5 });
    expect(plainOn.pending).toBe(0);
    expect(plainOff.kind).toBe(plainOn.kind);
    expect(listTraceDir()).toBeNull();

    // Explain returns its plan before retrieval, so main answers even though
    // the query cannot be converted. Tracing must not throw first.
    const explainOff = await searchOutcome(false, { q: weird, since, explain: true, limit: 5 });
    const explainOn = await searchOutcome(true, { q: weird, since, explain: true, limit: 5 });
    expect(explainOn.pending).toBe(0);
    expect(explainOff.kind).toBe("response");
    expect(explainOn.kind).toBe("response");
    if (explainOff.kind === "response" && explainOn.kind === "response") {
      expect(explainOff.status).toBe(200);
      expect(explainOn.body.explain).toBe(true);
      expect(explainOff.body.explain).toBe(true);
    }
    expect(listTraceDir()).toBeNull();

    // A non-convertible q on a vector-only request whose vector leg finds no
    // rows: retrieval answers with an empty list without converting q, and the
    // trace must neither throw nor change the response.
    process.env.FLAIR_RETRIEVAL_MODE = "vector-only";
    try {
      reset();
      _resetGuardForTests();
      await embeddingSpaceVerdict();
      const deadline = Date.now() + 2000;
      while (spaceGuardState().state === "unverified" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const vecOff = await searchOutcome(false, { q: weird, since, queryEmbedding: [1, 0, 0, 0], limit: 5 }, false);
      const vecOn = await searchOutcome(true, { q: weird, since, queryEmbedding: [1, 0, 0, 0], limit: 5 }, false);
      expect(vecOn.pending).toBe(0);
      expect(vecOff).toEqual(vecOn);
      expect(vecOff.kind).toBe("response");
      expect(vecOff.kind === "response" && vecOff.body.results).toEqual([]);
      // No guard warning: the supplied embedding stayed in the vector leg.
      expect(vecOff.kind === "response" && vecOff.body._warning).toBeUndefined();
      expect(listTraceDir()).toBeNull();
    } finally {
      delete process.env.FLAIR_RETRIEVAL_MODE;
    }
  });
});

describe("flair#3405 — each leg reports its own updatedAt", () => {
  it("an id rescued only by the lexical leg carries its own updatedAt", async () => {
    reset();
    const LEX = "2026-04-01T00:00:00.000Z";
    const VEC = "2026-04-02T00:00:00.000Z";
    memoryStore.set("mem-lex", record("mem-lex", "alpha shared launch memo", [0, 1, 0, 0], LEX));
    memoryStore.set("mem-vec", record("mem-vec", "alpha shared launch memo", [1, 0, 0, 0], VEC));
    vectorHidden.add("mem-lex");

    let legs: any;
    await retrieveCandidates({
      queryEmbedding: [1, 0, 0, 0],
      q: "alpha shared launch memo",
      conditions: [
        { attribute: "agentId", comparator: "equals", value: AGENT },
        { attribute: "archived", comparator: "not_equal", value: true },
      ],
      limit: 10,
      scoring: "raw",
      minScore: 0,
      agentId: AGENT,
      mode: "hybrid",
      onTraceLegs: (next: any) => { legs = next; },
    } as any);

    expect(legs.vector.map((e: any) => e.id)).not.toContain("mem-lex");
    expect(legs.bm25.find((e: any) => e.id === "mem-lex")).toEqual({ id: "mem-lex", updatedAt: LEX });
  });

  it("an id seen at one version by the vector leg and another by the lexical leg reports each", async () => {
    reset();
    const V1 = "2026-05-01T00:00:00.000Z";
    const V2 = "2026-05-02T00:00:00.000Z";
    memoryStore.set("mem-same", record("mem-same", "alpha shared launch memo", [1, 0, 0, 0], V1));
    lexicalUpdatedAt.set("mem-same", V2);

    let legs: any;
    await retrieveCandidates({
      queryEmbedding: [1, 0, 0, 0],
      q: "alpha shared launch memo",
      conditions: [
        { attribute: "agentId", comparator: "equals", value: AGENT },
        { attribute: "archived", comparator: "not_equal", value: true },
      ],
      limit: 10,
      scoring: "raw",
      minScore: 0,
      agentId: AGENT,
      mode: "hybrid",
      onTraceLegs: (next: any) => { legs = next; },
    } as any);

    expect(legs.vector.find((e: any) => e.id === "mem-same")).toEqual({ id: "mem-same", updatedAt: V1 });
    expect(legs.bm25.find((e: any) => e.id === "mem-same")).toEqual({ id: "mem-same", updatedAt: V2 });
  });

  it("indexed hybrid retrieval reports the lexical version separately from the vector and fused versions", async () => {
    reset();
    const V1 = "2026-05-01T00:00:00.000Z";
    const V2 = "2026-05-02T00:00:00.000Z";
    // The table double serves the older version to the vector read and the
    // newer one to the indexed scan, the case the semantic map already holds.
    memoryStore.set("mem-same", record("mem-same", "alpha shared launch memo", [1, 0, 0, 0], V1));
    lexicalUpdatedAt.set("mem-same", V2);
    process.env.FLAIR_BM25_INDEX = "true";
    __resetBm25IndexForTests();

    let legs: any;
    await retrieveCandidates({
      queryEmbedding: [1, 0, 0, 0],
      q: "alpha shared launch memo",
      conditions: [
        { attribute: "agentId", comparator: "equals", value: AGENT },
        { attribute: "archived", comparator: "not_equal", value: true },
      ],
      limit: 10,
      scoring: "raw",
      minScore: 0,
      agentId: AGENT,
      mode: "hybrid",
      onTraceLegs: (next: any) => { legs = next; },
    } as any);

    expect(legs.vector.find((e: any) => e.id === "mem-same")).toEqual({ id: "mem-same", updatedAt: V1 });
    expect(legs.bm25.find((e: any) => e.id === "mem-same")).toEqual({ id: "mem-same", updatedAt: V2 });
    expect(legs.fused).toEqual([{ id: "mem-same", updatedAt: V1 }]);
  });

  it("a vector-only call records the vector leg from the stored row", async () => {
    reset();
    const V = "2026-06-01T00:00:00.000Z";
    memoryStore.set("mem-vec", record("mem-vec", "alpha shared launch memo", [1, 0, 0, 0], V));

    let legs: any;
    await retrieveCandidates({
      queryEmbedding: [1, 0, 0, 0],
      q: "alpha shared launch memo",
      conditions: [{ attribute: "agentId", comparator: "equals", value: AGENT }],
      limit: 10,
      scoring: "raw",
      minScore: 0,
      agentId: AGENT,
      mode: "vector-only",
      onTraceLegs: (next: any) => { legs = next; },
    } as any);

    expect(legs.vector).toEqual([{ id: "mem-vec", updatedAt: V }]);
    expect(legs.bm25).toEqual([]);
  });

  it("stores the exact prefix the embedding provider received and keys qh on the whole query", async () => {
    reset();
    memoryStore.set("mem-a", record("mem-a", "unrelated wording", [1, 0, 0, 0], "2026-03-01T00:00:00.000Z"));
    enableTrace();

    const prefix = "distinctive-prefix-3405-";
    const tail = "-tail-past-the-limit-3405";
    const long = prefix + "p".repeat(QUERY_TEXT_MAX_CHARS - prefix.length) + tail;
    expect(long.length).toBeGreaterThan(QUERY_TEXT_MAX_CHARS);
    await makeSearch({ tpsAgent: AGENT }).post({ q: long, limit: 5 });
    await new Promise((r) => setTimeout(r, 50));

    const expectedPrefix = long.slice(0, QUERY_TEXT_MAX_CHARS);
    expect(embeddingInputs[embeddingInputs.length - 1]).toBe(expectedPrefix);
    const key = readFileSync(join(traceRoot!, SEARCH_TRACE_DIR, SEARCH_TRACE_KEY_FILE));
    const longLine = traceLines().find((l) => l.qh === createHmac("sha256", key).update(long).digest("hex"));
    expect(longLine).toBeTruthy();
    const longEntry = queryEntries().find((e) => e.qh === longLine!.qh);
    expect(longEntry).toBeTruthy();
    expect(longEntry.text).toBe(expectedPrefix);
    expect(longEntry.text.length).toBe(QUERY_TEXT_MAX_CHARS);
    expect(longEntry.queryTruncated).toBe(true);
    expect(longLine!.qh).toBe(createHmac("sha256", key).update(long).digest("hex"));
    expect(longLine!.qh).not.toBe(createHmac("sha256", key).update(expectedPrefix).digest("hex"));

    // The exact limit is stored whole, not truncated.
    const exact = "e".repeat(QUERY_TEXT_MAX_CHARS);
    await makeSearch({ tpsAgent: AGENT }).post({ q: exact, limit: 5 });
    await new Promise((r) => setTimeout(r, 50));
    const exactLine = traceLines().find((l) => l.qh === createHmac("sha256", key).update(exact).digest("hex"));
    expect(exactLine).toBeTruthy();
    const exactEntry = queryEntries().find((e) => e.qh === exactLine!.qh);
    expect(exactEntry).toBeTruthy();
    expect(exactEntry.text).toBe(exact);
    expect(exactEntry.queryTruncated).toBe(false);
  });
});
