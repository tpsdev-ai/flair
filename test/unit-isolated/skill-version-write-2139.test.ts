// Mocked transactions exercise rollback under the subject-type lock.
import { describe, expect, test, beforeEach, mock } from "bun:test";
import { journalMap } from "../helpers/journal-map.ts";
import { memoryLockDouble } from "../helpers/memory-lock-double.ts";
import { rowStore } from "../helpers/staged-write-double.ts";

type Row = Record<string, any>;
const store = new Map<string, Row>();       // InstructionVersion rows
const memoryStore = new Map<string, Row>(); // Memory rows
const pointers = new Map<string, Row>();
const eventStore = new Map<string, Row>();
const locks = new Set<string>();
let failNextAppend = false;
let hideHead = false;

const primaryStore = {
  tryLock: (key: unknown) => { const k = JSON.stringify(key); if (locks.has(k)) return false; locks.add(k); return true; },
  unlock: (key: unknown) => { locks.delete(JSON.stringify(key)); },
  resetReadTxn: () => {},
};

const InstructionVersionTable = {
  primaryStore,
  validate() {},

  async *search(query: any, ctx?: any): AsyncGenerator<Row> {
    if (hideHead) return;
    const conds: any[] = query?.conditions ?? [];
    const rows = [...(ctx?.transaction?.versions ?? store).values()].filter((row) => conds.every((c) => row[c.attribute] === c.value));
    rows.sort((a, b) => Number(b.version) - Number(a.version));
    const limit = query?.limit ?? rows.length;
    for (const row of rows.slice(0, limit)) yield row;
  },
  async create(record: Row, ctx: any): Promise<void> {
    if (failNextAppend) { failNextAppend = false; throw new Error("append-write-failed"); }
    const rows = ctx?.transaction?.versions ?? store;
    if (rows.has(record.id)) throw new Error("Record already exists");
    rows.set(record.id, { ...record });
  },
};

const OrgEventTable = {
  validate() {},
  async *search() {},
  async create(record: Row, ctx: any): Promise<void> {
    const rows = ctx?.transaction?.events ?? eventStore;
    if (rows.has(record.id)) throw new Error("Record already exists");
    rows.set(record.id, { ...record });
  },
  async delete(id: string, ctx: any): Promise<void> {
    (ctx?.transaction?.events ?? eventStore).delete(id);
  },
};

const MemoryTable = {
  validate() {},
  primaryStore: { ...memoryLockDouble(), ...rowStore(() => memoryStore) },
  async put(row: Row, ctx?: any) {
    (ctx?.transaction?.memories ?? memoryStore).set(row.id, { ...row });
    return row;
  },
  async *search(query: any, ctx?: any): AsyncGenerator<Row> {
    const conds: any[] = query?.conditions ?? [];
    for (const row of [...(ctx?.transaction?.memories ?? memoryStore).values()]) {
      if (conds.every((c) => row[c.attribute] === c.value)) yield { ...row };
    }
  },
  async get(id: string, ctx?: any) { return (ctx?.transaction?.memories ?? memoryStore).get(id) ?? null; },
};

mock.module("harper", () => ({
  Resource: class {}, server: { http() {}, getUser: async () => null },
  databases: {
    flair: {
      InstructionVersion: InstructionVersionTable,
      OrgEvent: OrgEventTable,
      Memory: MemoryTable,
      MemoryCandidate: { async *search() {} },
      Soul: { async *search() {} },
      Instance: { async *search() {} },
      Agent: { get: async () => null, search: async () => [] },
    },
  },
}));

function mockTransaction(ctx: any, cb: (txn: any) => any): any {
  const context = ctx && typeof ctx === "object" ? ctx : {};
  if (context.transaction && context.transaction.open === 1) return cb(context.transaction);
  const txn: any = {
    open: 1, saveCommits: false, aborted: false,
    getReadTxn: () => ({ getTimestamp: () => 1 }),
    writes: [],
    addWrite(write: any) { this.writes.push(write); write.commit(1, null); return write; },
    versions: new Map(store), pointers: new Map(pointers), events: new Map(eventStore),
    abort() { this.open = 0; this.aborted = true; },
    commit() {
      this.open = 0;
      store.clear(); for (const [id, row] of this.versions) store.set(id, row);
      memoryStore.clear(); for (const [id, row] of this.memories) memoryStore.set(id, row);
      pointers.clear(); for (const [id, row] of this.pointers) pointers.set(id, row);
      eventStore.clear(); for (const [id, row] of this.events) eventStore.set(id, row);
    },
  };
  txn.memories = journalMap(memoryStore, MemoryTable.primaryStore, txn);
  context.transaction = txn;
  let result: any;
  try { result = cb(txn); } catch (e) { txn.abort(); throw e; }
  if (result && typeof result.then === "function") {
    return result.then((r: any) => { txn.commit(); return r; }, (e: any) => { txn.abort(); throw e; });
  }
  txn.commit();
  return result;
}

const { runSkillVersionWrite, resolveSkillHead, closedSkillPayloadReadable, defaultSkillHooks, prepareSkillBody, buildSkillSuccessorRow } = await import("../../resources/skill-version-write.ts");
const { discardSuppliedVector, hasSuppliedEmbedding, suppliesEmbeddingModel } = await import("../../resources/memory-supplied-vector.ts");
const { recordDigest, valueDigest } = await import("../../resources/instruction-version-record.ts");
const { deriveSkillSubjectId } = await import("../../resources/skill-subject.ts");

const agentCtx = () => ({ request: { tpsAgent: "agent-a", tpsAgentIsAdmin: false, headers: new Headers({ authorization: "TPS-Ed25519 a1:1:n:s" }) } });
const operatorCtx = () => ({ request: { tpsAgent: "admin", tpsAgentIsAdmin: true, headers: new Headers({ authorization: "Basic ok" }) } });

function failHook<T>(message: string): () => Promise<T> {
  return async () => { throw new Error(message); };
}

beforeEach(() => {
  store.clear(); memoryStore.clear(); locks.clear(); pointers.clear(); eventStore.clear();
  failNextAppend = false; hideHead = false;
  (globalThis as any).transaction = mockTransaction;
});

/** The successor/close hooks write into the shared transaction's Memory map. */
const createSuccessor = async (successor: Row, shared: any) => {
  shared.transaction.memories.set(successor.id, { ...successor });
  return successor.id;
};
const closePredecessor = async (predecessor: Row, patch: Record<string, unknown>, shared: any) => {
  const rows = shared.transaction.memories;
  const existing = rows.get(predecessor.id);
  if (!existing) throw new Error(`close: ${predecessor.id} not found`);
  rows.set(predecessor.id, { ...existing, ...patch });
};

function liveSkill(id: string, subjectId: string | null, content: string, visibility = "shared"): Row {
  return { id, agentId: "agent-a", tags: ["skill"], trigger: "t", content, visibility, durability: "persistent", createdAt: "2020-01-01T00:00:00.000Z", ...(subjectId ? { skillSubjectId: subjectId } : {}) };
}

describe("skill POST version writes in a caller transaction", () => {
  test("a pointer refusal can release the caller context before rollback", async () => {
    const ctx = agentCtx() as any;
    const successor = liveSkill("joined", "joined", "joined content");
    const transaction = {
      open: 1, saveCommits: false, memories: new Map(), versions: new Map(),
      abort() {
        this.open = 0;
        this.memories.clear();
        this.versions.clear();
        delete ctx.transaction;
      },
    };
    ctx.transaction = transaction;
    const result = await runSkillVersionWrite({
      ctx, joinCallerTransaction: true, subjectId: "joined", agentId: "agent-a",
      head: (shared) => resolveSkillHead("joined", null, shared),
      plan: () => ({ kind: "create", predecessor: null, successor, closePatch: {}, value: successor.content, visibility: "shared", grantedClose: null }),
      hooks: {
        createSuccessor, closePredecessor,
        pointer: async () => {
          transaction.abort();
          return Response.json({ error: "pointer_write_failed" }, { status: 500 });
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("pointer refusal answered success");
    expect(result.response.status).toBe(500);
    expect(await result.response.json()).toEqual({ error: "pointer_write_failed" });
    expect(ctx.transaction).toBeUndefined();
    expect(transaction.memories.size).toBe(0);
    expect(transaction.versions.size).toBe(0);
    expect(memoryStore.size).toBe(0);
    expect(store.size).toBe(0);
  });

  for (const abort of [true, false]) {
    test(`the successor and version follow the caller's ${abort ? "abort" : "commit"}`, async () => {
      const ctx = agentCtx();
      const successor = liveSkill("joined", "joined", "joined content");
      const write = mockTransaction(ctx, async () => {
        const transaction = (ctx as any).transaction;
        const result = await runSkillVersionWrite({
          ctx, joinCallerTransaction: true, subjectId: "joined", agentId: "agent-a",
          head: (shared) => resolveSkillHead("joined", null, shared),
          plan: () => ({ kind: "create", predecessor: null, successor, closePatch: {}, value: successor.content, visibility: "shared", grantedClose: null }),
          hooks: { createSuccessor, closePredecessor },
        });
        expect(result.ok).toBe(true);
        expect((ctx as any).transaction).toBe(transaction);
        expect(transaction.open).toBe(1);
        expect(memoryStore.has("joined")).toBe(false);
        expect(store.has("skill:joined:1")).toBe(false);
        expect(transaction.memories.get("joined")).toEqual(successor);
        expect(transaction.versions.get("skill:joined:1").memoryId).toBe("joined");
        if (abort) throw new Error("caller abort");
      });
      if (abort) await expect(write).rejects.toThrow("caller abort");
      else await write;
      expect(memoryStore.has("joined")).toBe(!abort);
      expect(store.has("skill:joined:1")).toBe(!abort);
    });
  }
});

test("a close in the caller's transaction leaves that transaction's time as it is (flair#3524)", async () => {
  memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
  const ctx = agentCtx();
  await mockTransaction(ctx, async (transaction) => {
    const result = await runSkillVersionWrite({
      ctx, joinCallerTransaction: true, subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: (head) => ({ kind: "delete", predecessor: head!, closePatch: { validTo: "t" }, value: null, visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    expect(result.ok).toBe(true);
    expect(transaction.memories.get("m1").validTo).toBe("t");
    expect(transaction.timestamp).toBeUndefined();
  });
});

describe("flair#2139 S2 — skill version write: create", () => {
  test("a first create appends a create version referencing the successor", async () => {
    const successor = liveSkill("m1", null, "c1");
    successor.skillSubjectId = "m1";
    const res = await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: () => ({ kind: "create", predecessor: null, successor, closePatch: {}, value: "c1", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    expect(res.ok).toBe(true);
    const v = store.get("skill:m1:1")!;
    expect(v.subjectType).toBe("skill");
    expect(v.subjectId).toBe("m1");
    expect(v.kind).toBe("create");
    expect(v.memoryId).toBe("m1");
    expect(v.rowId).toBe("m1");
    expect(v.valueHash).toBe(valueDigest("c1"));
    expect(v.soulSnapshot).toBeNull();
    expect(v.actorKind).toBe("agent");
    expect(v.actorId).toBe("agent-a");
    expect(v.sourceClass).toBe("agent");
    expect(memoryStore.has("m1")).toBe(true);
  });

  test("an operator (Basic admin) is attributed as operator with the operator's id", async () => {
    const successor = liveSkill("m1", "m1", "c1");
    await runSkillVersionWrite({
      ctx: operatorCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: () => ({ kind: "create", predecessor: null, successor, closePatch: {}, value: "c1", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    const v = store.get("skill:m1:1")!;
    expect(v.actorKind).toBe("operator");
    expect(v.actorId).toBe("admin");
    expect(v.sourceClass).toBe("operator");
    expect(v.agentId, "the subject owner is distinct from the actor").toBe("agent-a");
  });
});

describe("flair#2139 S2 — skill version write: supersede and delete", () => {
  test("an update creates a successor, closes the predecessor, and chains the version", async () => {
    memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
    const successor = { ...liveSkill("m2", "m1", "c2"), supersedes: "m1", createdAt: "2020-01-02T00:00:00.000Z" };
    const res = await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: (head) => {
        expect(head?.id).toBe("m1");
        return { kind: "update", predecessor: head, successor, closePatch: { validTo: "2020-01-02T00:00:00.000Z" }, value: "c2", visibility: "shared", grantedClose: null };
      },
      hooks: { createSuccessor, closePredecessor },
    });
    expect(res.ok).toBe(true);
    const v = store.get("skill:m1:1")!;
    expect(v.kind).toBe("update");
    expect(v.memoryId).toBe("m2");
    expect(memoryStore.get("m1")!.validTo).toBe("2020-01-02T00:00:00.000Z");
    expect(memoryStore.get("m2")!.supersedes).toBe("m1");
    expect(memoryStore.get("m2")!.skillSubjectId).toBe("m1");
  });

  for (const status of [200, 409]) {
    test(`delete close Response status ${status} returns write_response_withheld without a version append`, async () => {
      memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
      const result = await runSkillVersionWrite({
        ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
        head: (shared) => resolveSkillHead("m1", null, shared),
        plan: (head) => ({ kind: "delete", predecessor: head!, closePatch: { validTo: "t" }, value: null, visibility: "shared", grantedClose: null }),
        hooks: { createSuccessor, closePredecessor: async () => Response.json({ embedding: [1] }, { status }) },
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.response.status).toBe(500);
      expect((await result.response.json()).error).toBe("write_response_withheld");
      expect(memoryStore.get("m1")!.validTo).toBeUndefined();
      expect(store.size).toBe(0);
    });
  }

  test("a logical delete closes the head and appends a tombstone with no payload", async () => {
    memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
    const res = await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: (head) => ({ kind: "delete", predecessor: head!, closePatch: { validTo: "2020-01-09T00:00:00.000Z" }, value: null, visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    expect(res.ok).toBe(true);
    const v = store.get("skill:m1:1")!;
    expect(v.kind).toBe("delete");
    expect(v.memoryId ?? null).toBeNull();
    expect(v.valueHash).toBeNull();
    expect(memoryStore.get("m1")!.validTo).toBe("2020-01-09T00:00:00.000Z");
  });

  test("the subject id a successor carries is the predecessor's established subject", () => {
    // An unenrolled predecessor adopts its own id as the subject.
    const subject = deriveSkillSubjectId({ newPhysicalId: "m2", predecessor: { id: "m1" } });
    expect(subject).toBe("m1");
  });
});

describe("flair#2139 S2 — skill version write atomicity", () => {
  async function attemptUpdate(overrides: any = {}) {
    memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
    const successor = { ...liveSkill("m2", "m1", "c2"), supersedes: "m1", createdAt: "2020-01-02T00:00:00.000Z" };
    return runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: () => ({ kind: "update", predecessor: memoryStore.get("m1") ?? null, successor, closePatch: { validTo: "2020-01-02T00:00:00.000Z" }, value: "c2", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor, ...overrides },
    });
  }

  for (const hook of ["createSuccessor", "closePredecessor"]) {
    for (const status of [200, 409]) {
      test(`${hook} Response status ${status} returns write_response_withheld without a version append`, async () => {
        const result = await attemptUpdate({ [hook]: async () => Response.json({ embedding: [1] }, { status }) });
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("expected a refusal");
        expect(result.response.status).toBe(500);
        expect(await result.response.json()).toEqual({
          error: "write_response_withheld",
          message: "the server does not report this write's result; read the row to see what is stored",
        });
        expect(memoryStore.get("m1")!.validTo).toBeUndefined();
        expect(memoryStore.has("m2")).toBe(false);
        expect(store.size).toBe(0);
      });
    }
  }

  test("a successor-write failure leaves NO successor, NO close and NO version", async () => {
    const res = await attemptUpdate({ createSuccessor: failHook("successor-write-failed") });
    expect(res.ok).toBe(false);
    expect(memoryStore.get("m1")!.validTo).toBeUndefined();
    expect(memoryStore.has("m2")).toBe(false);
    expect(store.size).toBe(0);
  });

  test("a predecessor-close failure rolls the successor back and appends NO version", async () => {
    const res = await attemptUpdate({ closePredecessor: failHook("close-failed") });
    expect(res.ok).toBe(false);
    expect(memoryStore.get("m1")!.validTo).toBeUndefined();
    expect(memoryStore.has("m2")).toBe(false);
    expect(store.size).toBe(0);
  });

  test("a pointer-write failure rolls back the successor, close and pointer", async () => {
    let reached = false;
    const pointerBefore = { memoryId: "m1" };
    pointers.set("m1", pointerBefore);
    const res = await attemptUpdate({ pointer: async (shared: any) => {
      reached = true;
      expect(shared.transaction.memories.get("m2")).toBeDefined();
      expect(shared.transaction.memories.get("m1").validTo).toBeString();
      shared.transaction.pointers.delete("m1");
      shared.transaction.pointers.set("m2", { memoryId: "m2" });
      throw new Error("pointer-write-failed");
    } });
    expect(reached).toBe(true);
    expect(res.ok).toBe(false);
    expect(memoryStore.get("m1")!.validTo).toBeUndefined();
    expect(memoryStore.has("m2")).toBe(false);
    expect([...pointers.entries()]).toEqual([["m1", pointerBefore]]);
    expect(store.size).toBe(0);
  });

  test("a version-append failure rolls back the successor and the close", async () => {
    failNextAppend = true;
    const res = await attemptUpdate();
    expect(res.ok).toBe(false);
    expect(memoryStore.get("m1")!.validTo).toBeUndefined();
    expect(memoryStore.has("m2")).toBe(false);
    expect(store.size).toBe(0);
  });

  test("a duplicate version id rolls the whole write back", async () => {
    memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
    // Hide the head so the next append is allocated the already-occupied sequence.
    store.set("skill:m1:1", { id: "skill:m1:1", version: 1n, recordHash: "x", subjectType: "skill", subjectId: "m1", kind: "create" });
    hideHead = true;
    const successor = { ...liveSkill("m2", "m1", "c2"), supersedes: "m1", createdAt: "2020-01-02T00:00:00.000Z" };
    const res = await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: () => ({ kind: "update", predecessor: memoryStore.get("m1") ?? null, successor, closePatch: { validTo: "2020-01-02T00:00:00.000Z" }, value: "c2", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    expect(res.ok).toBe(false);
    expect(store.size).toBe(1);
    expect(store.get("skill:m1:1")!.recordHash).toBe("x");
    expect(memoryStore.get("m1")!.validTo).toBeUndefined();
    expect(memoryStore.has("m2")).toBe(false);
  });

  test("the appended record digest chains to the predecessor digest", async () => {
    memoryStore.set("m1", liveSkill("m1", "m1", "c1"));
    const s2 = { ...liveSkill("m2", "m1", "c2"), supersedes: "m1", createdAt: "2020-01-02T00:00:00.000Z" };
    await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: (head) => ({ kind: "update", predecessor: head, successor: s2, closePatch: { validTo: "2020-01-02T00:00:00.000Z" }, value: "c2", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    const s3 = { ...liveSkill("m3", "m1", "c3"), supersedes: "m2", createdAt: "2020-01-03T00:00:00.000Z" };
    await runSkillVersionWrite({
      ctx: agentCtx(), subjectId: "m1", agentId: "agent-a",
      head: (shared) => resolveSkillHead("m1", null, shared),
      plan: (head) => ({ kind: "update", predecessor: head, successor: s3, closePatch: { validTo: "2020-01-03T00:00:00.000Z" }, value: "c3", visibility: "shared", grantedClose: null }),
      hooks: { createSuccessor, closePredecessor },
    });
    const v1 = store.get("skill:m1:1")!;
    const v2 = store.get("skill:m1:2")!;
    expect(v2.previousVersionHash).toBe(v1.recordHash);
    for (const v of [v1, v2]) expect(v.recordHash).toBe(recordDigest(v));
  });
});


test("a closed root payload is denied once its successor expires", async () => {
  const root = { ...liveSkill("root", "root", "old"), validTo: "2020-01-01T00:00:00.000Z" };
  const successor = { ...liveSkill("s1", "root", "new"), expiresAt: "2999-01-01T00:00:00.000Z" };
  memoryStore.set("root", root);
  memoryStore.set("s1", successor);
  store.set("v2", { id: "v2", subjectType: "skill", subjectId: "root", agentId: "agent-a", visibility: "shared", kind: "update", memoryId: "s1", version: 2 });
  expect(await closedSkillPayloadReadable(root, "reader")).toBe(true);
  successor.expiresAt = "2020-01-01T00:00:00.000Z";
  expect(await closedSkillPayloadReadable(root, "reader")).toBe(false);
  expect(await resolveSkillHead("root", "root", undefined)).toBeNull();
  expect(await closedSkillPayloadReadable(root, "agent-a")).toBe(false);
});


test("a live successor does not bypass a missing or inconsistent version authority", async () => {
  const root = { ...liveSkill("root", "root", "old"), validTo: "2020-01-01T00:00:00.000Z" };
  memoryStore.set("root", root);
  memoryStore.set("s1", liveSkill("s1", "root", "new"));
  expect(await closedSkillPayloadReadable(root, "reader")).toBe(false);
  const authority = { id: "v2", subjectType: "skill", subjectId: "root", agentId: "other-owner", visibility: "shared", kind: "update", memoryId: "s1", version: 2 };
  store.set("v2", authority);
  expect(await closedSkillPayloadReadable(root, "reader")).toBe(false);
  authority.agentId = "agent-a";
  expect(await closedSkillPayloadReadable(root, "reader")).toBe(true);
});

for (const empty of [[], new Float32Array(0), new Uint8Array(0)]) {
  test(`skill successor and predecessor writes store empty ${empty.constructor.name} as null`, async () => {
    const successor = { ...liveSkill("successor", "root", "new"), embedding: empty };
    const predecessor = { ...liveSkill("root", "root", "old"), embedding: empty };
    await defaultSkillHooks.createSuccessor!(successor, {});
    await defaultSkillHooks.closePredecessor!(predecessor, { validTo: new Date().toISOString() }, {});
    expect(memoryStore.get("successor")?.embedding).toBeNull();
    expect(memoryStore.get("root")?.embedding).toBeNull();
  });
}

describe("carried skill vector stamps", () => {
  const stored = { tags: ["skill"], content: "procedure", trigger: "when needed", embedding: [1, 2, 3], embeddingModel: "stored-model" };

  test("a non-admin supplied vector without a stamp discards the inherited skill stamp", async () => {
    const auth = { kind: "agent" as const, agentId: "agent-a", isAdmin: false };
    const input = { embedding: [4, 5, 6] };
    const supplied = { vector: hasSuppliedEmbedding(input.embedding), stamp: suppliesEmbeddingModel(input) };
    const prepared = await prepareSkillBody(input, stored, auth);
    if (prepared instanceof Response) throw new Error(await prepared.text());
    expect(prepared.content.embedding).toEqual(input.embedding);
    expect(prepared.content.embeddingModel).toBe(stored.embeddingModel);
    expect(discardSuppliedVector(prepared.content, auth, supplied)).toBe(true);
    expect(prepared.content).not.toHaveProperty("embedding");
    expect(prepared.content).not.toHaveProperty("embeddingModel");
    const successor = buildSkillSuccessorRow({
      auth, base: prepared.content, predecessorRow: stored, successorId: "successor", subjectId: "skill",
      supersedes: "skill", now: new Date().toISOString(),
    });
    expect(successor).not.toHaveProperty("embedding");
    expect(successor).not.toHaveProperty("embeddingModel");
  });

  test.each([
    { label: "administrator", auth: { kind: "agent" as const, agentId: "admin", isAdmin: true } },
    { label: "trusted in-process caller", auth: { kind: "internal" as const } },
  ])("$label keeps its replacement stamp", async ({ auth }) => {
    const prepared = await prepareSkillBody({ embeddingModel: "replacement-model" }, stored, auth);
    if (prepared instanceof Response) throw new Error(await prepared.text());
    expect(discardSuppliedVector(prepared.content, auth, { vector: false, stamp: true })).toBe(false);
    expect(prepared.content.embedding).toEqual(stored.embedding);
    expect(prepared.content.embeddingModel).toBe("replacement-model");
    const successor = buildSkillSuccessorRow({
      auth, base: { embeddingModel: "replacement-model" }, predecessorRow: stored, successorId: "successor",
      subjectId: "skill", supersedes: "skill", now: new Date().toISOString(),
    });
    expect(successor.embedding).toEqual(stored.embedding);
    expect(successor.embeddingModel).toBe("replacement-model");
  });

  test.each(["stored-model", undefined])("a non-admin retains the stored stamp %s", async (stamp) => {
    const source = { ...stored, embeddingModel: stamp };
    const prepared = await prepareSkillBody({ embeddingModel: "replacement-model" }, source, { kind: "agent", agentId: "agent-a", isAdmin: false });
    if (prepared instanceof Response) throw new Error(await prepared.text());
    expect(discardSuppliedVector(prepared.content, { kind: "agent", agentId: "agent-a", isAdmin: false }, { vector: false, stamp: true })).toBe(false);
    expect(prepared.content.embedding).toEqual(stored.embedding);
    expect(prepared.content.embeddingModel).toBe(stamp);
    const successor = buildSkillSuccessorRow({
      auth: { kind: "agent", agentId: "agent-a", isAdmin: false }, base: prepared.content, predecessorRow: source,
      successorId: "successor", subjectId: "skill", supersedes: "skill", now: new Date().toISOString(),
    });
    expect(successor.embedding).toEqual(stored.embedding);
    expect(successor.embeddingModel).toBe(stamp);
  });
});
