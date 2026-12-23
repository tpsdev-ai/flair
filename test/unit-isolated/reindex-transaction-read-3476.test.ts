/**
 * reindex-transaction-read-3476.test.ts — the single-row `_reindex` re-PUT
 * builds its row from the row read inside its write transaction (flair#3476).
 *
 * The fake table below records the context of every read and write. The
 * pre-transaction read returns one `meta` object; the in-transaction rebuild
 * read returns a DIFFERENT object with the SAME value. The re-PUT body omits
 * `meta`, so the row it writes can only carry the second object if that read
 * joined the write's transaction. A fresh-context read during the rebuild
 * returns the first object, which is what the pre-fix code passed.
 */
import { beforeEach, expect, mock, test } from "bun:test";
import { memoryLockDouble } from "../helpers/memory-lock-double";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;

mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async () => [1, 0, 0, 0],
  getModelId: () => "mock-embedding-model",
  getMode: () => "local",
  EMBEDDING_ENGINE: "gguf",
}));

let memoryStore: Map<string, any>;
let getCalls: Array<{ id: string; ctx: any }>;
let putCalls: Array<{ row: any; ctx: any }>;
let preRow: any;
let inRow: any;
// Every row handed to the lexical index hook, with the number of reads made
// before it; the reads made before the commit; whether the commit is discarded.
let lexicalUpserts: Array<{ row: any; readsBefore: number }>;
let readsAtCommit: number;
let discardCommit: boolean;

mock.module("../../resources/bm25-index-service.ts", () => ({
  noteMemoryDelete: () => {},
  noteMemoryUpsert: (row: any) => {
    lexicalUpserts.push({ row, readsBefore: getCalls.length });
  },
}));

class BaseMemory {
  static primaryStore = memoryLockDouble();
  getId() { return (this as any).id; }
  async get(target?: any) {
    return BaseMemory.get(target);
  }
  static async get(id: any, ctx?: any) {
    const key = typeof id === "string" ? id : id?.id;
    getCalls.push({ id: key, ctx });
    // The pre-transaction read (no context) sees the row this request was
    // validated against. The in-transaction read sees the row that transaction
    // is ordered after. Any other context is a separate read of committed state.
    if (getCalls.length === 1) return preRow;
    if (ctx && ctx === (globalThis as any).__theTransactionContext) return inRow;
    // A separate context reads committed state. It sees `preRow` until the
    // staged write lands and continues to see `preRow` if the commit is discarded.
    return memoryStore.get(key) ?? preRow;
  }
  static async put(content: any, ctx?: any) {
    putCalls.push({ row: content, ctx });
    const txn = ctx?.transaction;
    if (txn && txn.open === 1) txn.staged.set(content.id, { ...content });
    else memoryStore.set(content.id, { ...content });
  }
  search() {
    async function* gen() { for (const r of memoryStore.values()) yield r; }
    return gen();
  }
  static search(_query?: any) {
    async function* gen() { for (const r of memoryStore.values()) yield r; }
    return gen();
  }
}

mock.module("harper", () => ({
  databases: {
    flair: {
      Memory: BaseMemory,
      MemoryGrant: { search: () => (async function* () {})() },
      Agent: { get: async () => null, search: async () => [] },
      Instance: { search: () => (async function* () {})() },
    },
  },
  Resource: class {},
  logger: { warn: () => {} },
  server: { http: () => {}, getUser: async () => null },
}));

const { Memory } = await import("../../resources/Memory.ts");

(globalThis as any).transaction = (ctx: any, cb: (txn: any) => any) => {
  if (ctx?.transaction && ctx.transaction.open === 1) return cb(ctx.transaction);
  const txn: any = {
    open: 1, saveCommits: false, staged: new Map<string, any>(),
    abort() { this.open = 0; },
    commit() {
      this.open = 0;
      readsAtCommit = getCalls.length;
      if (!discardCommit) for (const [id, row] of this.staged) memoryStore.set(id, row);
    },
  };
  const c = ctx && typeof ctx === "object" ? ctx : {};
  c.transaction = txn;
  (globalThis as any).__theTransactionContext = c;
  return Promise.resolve(cb(txn)).then(
    (r) => { txn.commit(); return r; },
    (e) => { txn.abort(); throw e; },
  );
};

beforeEach(() => {
  memoryStore = new Map();
  getCalls = [];
  putCalls = [];
  lexicalUpserts = [];
  readsAtCommit = -1;
  discardCommit = false;
  preRow = { id: "mr", agentId: "alice", content: "note", createdAt: "2026-01-01T00:00:00.000Z", instanceToken: "token-a", meta: { a: 1, b: 2 }, retrievalCount: 3 };
  // A distinct object with the same value (key order differs; deep equality holds).
  inRow = { ...preRow, meta: { b: 2, a: 1 } };
  memoryStore.set("mr", preRow);
});

test("the rebuild read joins the write's transaction and the staged row carries its object", async () => {
  const resource: any = new (Memory as any)();
  resource.id = "mr";
  resource.getContext = () => undefined; // internal caller: the admin gate passes
  const result: any = await resource.put({ id: "mr", _reindex: true, retrievalCount: 5 });

  expect(result instanceof Response).toBe(false);
  expect(putCalls).toHaveLength(1);
  // The staged row carries the SECOND (in-transaction) object, not the first.
  expect(putCalls[0].row.meta).toBe(inRow.meta);
  expect(putCalls[0].row.meta).not.toBe(preRow.meta);
  // The rebuild read and the write share one context (one transaction); the
  // initial read was taken outside it.
  expect(getCalls.length).toBeGreaterThanOrEqual(2);
  expect(getCalls[1].ctx).toBe(putCalls[0].ctx);
  expect(getCalls[1].ctx).not.toBe(getCalls[0].ctx);
  // The committed row carries the in-transaction object too.
  expect(memoryStore.get("mr").meta).toEqual(inRow.meta);
  // The lexical hook is called once, with the staged row, after the
  // post-commit verification read (the one read after the commit).
  expect(readsAtCommit).toBeGreaterThanOrEqual(2);
  expect(getCalls.length - readsAtCommit).toBe(1);
  expect(lexicalUpserts).toHaveLength(1);
  expect(lexicalUpserts[0].row).toBe(putCalls[0].row);
  expect(lexicalUpserts[0].readsBefore).toBe(getCalls.length);
});

test("a refused post-commit verification does not call the lexical hook", async () => {
  // The commit resolves, but the stored row stays the one read before it.
  discardCommit = true;
  const resource: any = new (Memory as any)();
  resource.id = "mr";
  resource.getContext = () => undefined; // internal caller: the admin gate passes
  const result: any = await resource.put({ id: "mr", _reindex: true, retrievalCount: 5 });

  expect(result instanceof Response).toBe(true);
  expect(result.status).toBe(409);
  const body = await result.json();
  expect(body.error).toBe("stored_row_changed");
  expect(body.message).toBe("Memory row did not match the expected state");
  expect(putCalls).toHaveLength(1);
  // The verification read ran after the commit, and refused.
  expect(readsAtCommit).toBeGreaterThanOrEqual(2);
  expect(getCalls.length - readsAtCommit).toBe(1);
  expect(lexicalUpserts).toHaveLength(0);
});

// The stored row below carries no id of its own (a synthetic row).
// Supplying the URL-bound ID makes the protected-field check reject the
// missing stored ID on the first read. Without the fallback, these fixtures
// reach the transactional comparison.
for (const bound of ["mr", 0] as const) {
  test(`an omitted-id re-PUT of an id-less stored row is refused at address ${JSON.stringify(bound)}`, async () => {
    preRow = { agentId: "alice", content: "note", meta: { a: 1, b: 2 }, retrievalCount: 3 };
    memoryStore.set(String(bound), preRow);
    const resource: any = new (Memory as any)();
    resource.id = bound;
    resource.getContext = () => undefined; // internal caller: the admin gate passes
    const result: any = await resource.put({ _reindex: true, retrievalCount: 5 });

    expect(result instanceof Response).toBe(true);
    expect(result.status).toBe(409);
    expect((await result.json()).error).toBe("reindex_would_change_row");
    expect(getCalls).toHaveLength(1);
    expect(putCalls).toHaveLength(0);
  });
}
