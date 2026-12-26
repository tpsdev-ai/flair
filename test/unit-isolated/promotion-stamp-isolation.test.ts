/**
 * A stamp failure after a successful Memory write does not abort the
 * auto-promote sweep, and the candidate whose promotion it stopped stays
 * pending (Bugbot Medium on #1534, flair#2645); on the manual path it fails the
 * request (flair#2354). Isolated: owns the harper + Memory mocks.
 */
import { describe, expect, test, beforeEach, afterAll, mock } from "bun:test";
import { installFakeHarperTransaction } from "../helpers/fake-harper-txn";

const candidatePuts: any[] = [];
const memoryPuts: any[] = [];
const stampReadContexts: any[] = [];

// Model Harper's global transaction (the write-back helper reaches it there).
const txn = installFakeHarperTransaction(() => {});
afterAll(() => txn.restore());

const candidates = [
  { id: "cand-1", agentId: "alice", status: "pending", claim: "Eligible auto-promote claim one about release rollback.", scopeTag: "adk:app:alice", sourceMemoryIds: [] },
  { id: "cand-2", agentId: "alice", status: "pending", claim: "Eligible auto-promote claim two about deploy verification.", scopeTag: "adk:app:alice", sourceMemoryIds: [] },
];

const pendingManual = {
  id: "cand-manual",
  agentId: "alice",
  status: "pending",
  claim: "Manual promotion fixture about release verification.",
  sourceMemoryIds: [],
};

mock.module("../../resources/Memory.ts", () => ({
  Memory: {
    put: async (row: any) => {
      memoryPuts.push(row);
      return row;
    },
    get: async () => null,
  },
}));

mock.module("harper", () => ({
  databases: {
    flair: {
      // The base class of resources/MemoryCandidate.ts, which reads and writes it as a table too.
      MemoryCandidate: class {
        static search() { return (async function* () { for (const c of candidates) yield { ...c }; })(); }
        static async get(id: string) { return { ...[pendingManual, ...candidates].find((c) => c.id === id) }; }
        static async put(row: any) { candidatePuts.push(row); }
        static async update(_id: string, fields: any) { candidatePuts.push(fields); }
      },
      // Stamp reads the raw table. Returning null makes stampMemoryPromotion
      // throw — the Isolated wrapper must catch that.
      Memory: {
        // No earlier promoted row for any candidate: the sweep's reuse lookup finds none.
        search: () => (async function* () {})(),
        primaryStore: { tryLock: () => true, unlock: () => {} },
        get: async (_id: string, ctx?: any) => { stampReadContexts.push(ctx); return null; },
        put: async () => { throw new Error("stamp put should not run when get misses"); },
        update: async () => { throw new Error("stamp update should not run when get misses"); },
      },
    },
  },
  Resource: class {},
  logger: { warn: () => {} },
  server: { http: () => {}, getUser: async () => null },
}));

mock.module("../../resources/agent-auth.ts", () => ({
  allowVerified: async () => true,
  annotatedCallerIsAdmin: async () => false,
  resolveAgentAuth: async () => ({ kind: "agent", agentId: "alice", isAdmin: false }),
}));

const { stampMemoryPromotion, stampMemoryPromotionIsolated } = await import("../../resources/promotion-stamp.ts");
const { AutoPromoteCandidates } = await import("../../resources/AutoPromoteCandidates.ts");
const { PromoteMemoryCandidate } = await import("../../resources/PromoteMemoryCandidate.ts");

beforeEach(() => {
  candidatePuts.length = 0;
  memoryPuts.length = 0;
  stampReadContexts.length = 0;
});

describe("stampMemoryPromotionIsolated", () => {
  test("a stamp throw does not escape", async () => {
    await expect(stampMemoryPromotion("m1", "reviewer", "t")).rejects.toThrow("was not written");
    expect(await stampMemoryPromotionIsolated("m1", "reviewer", "t")).toBe(false);
  });
});

describe("AutoPromoteCandidates stamp isolation", () => {
  test("a stamp failure after a Memory write does not stop the sweep, and leaves the candidate unpromoted", async () => {
    const r: any = new (AutoPromoteCandidates as any)();
    r.getContext = () => ({ request: { tpsAgent: "alice", tpsAgentIsAdmin: false } });
    const result = await r.post({ agentId: "alice" });
    expect(result.promoted).toHaveLength(0);
    expect(result.count).toBe(0);
    expect(memoryPuts).toHaveLength(2);
    expect(candidatePuts).toHaveLength(0);
    expect(result.skipped).toEqual(candidates.map(({ id }) => ({ id, reason: "memory_write_error" })));
  });
});

describe("PromoteMemoryCandidate stamp failure", () => {
  test("with the request transaction open, a stamp failure fails the request and leaves the candidate pending", async () => {
    const r: any = new (PromoteMemoryCandidate as any)();
    // A modelled open request transaction (the shape isJoinableTransaction
    // accepts); the promotion runs in a transaction of its own.
    const ctx = { request: { tpsAgent: "alice", tpsAgentIsAdmin: false }, transaction: { open: 1 } };
    r.getContext = () => ctx;
    await expect(r.post({ candidateId: "cand-manual", rationale: "reviewed the claim" })).rejects.toThrow("was not written");
    // The stamp's read in the promotion's transaction, then the search index's read of the stored row.
    expect(stampReadContexts).toHaveLength(2);
    expect(stampReadContexts[0]).toBe(ctx);
    expect(stampReadContexts[1]).toEqual({});
    expect(memoryPuts).toHaveLength(1);
    expect(candidatePuts).toHaveLength(0);
  });
});
