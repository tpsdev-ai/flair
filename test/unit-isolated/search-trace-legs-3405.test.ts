/**
 * flair#3405 slice 1 — trace legs and the trace's abstained/guarded flags,
 * driven through the shipped retrieval core and SemanticSearch.post().
 *
 * unit-isolated because the `harper` module and the embeddings provider are
 * mocked process-wide (flair#691). The real-Harper path lives in
 * test/integration/search-trace-3405.test.ts; these tests own the branches that
 * a bm25-only instance cannot reach: the vector leg, abstention, and a
 * non-uniform embedding-space verdict.
 */
import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetSearchTraceForTests,
  _searchTracePathsForTests,
  SEARCH_TRACE_MARKER,
} from "../../resources/search-trace";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
process.env.FLAIR_BM25_INDEX = "false";
delete process.env.FLAIR_HYBRID_RETRIEVAL;
delete process.env.FLAIR_RETRIEVAL_MODE;
delete process.env.FLAIR_SEARCH_TRACE;

mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async () => null,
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

function memorySearchGen(query: any) {
  const conditions = Array.isArray(query) ? query : Array.isArray(query?.conditions) ? query.conditions : [];
  let records = Array.from(memoryStore.values());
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
const { _resetGuardForTests, embeddingSpaceVerdict, spaceGuardState } = await import("../../resources/embedding-space-guard.ts");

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
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no trace line was written");
}

function reset() {
  memoryStore = new Map();
  pointerStore = new Map();
  memoryGrants = [];
}

afterEach(() => {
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
