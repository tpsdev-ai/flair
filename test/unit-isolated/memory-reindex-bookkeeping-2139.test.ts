import { describe, expect, test, beforeEach, mock } from "bun:test";
import { DECLARED_MEMORY_ATTRIBUTES } from "../../src/lib/memory-attributes.ts";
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

class BaseMemory {
  /** flair#2478: Memory PUT/PATCH refuse a store with no per-id lock; this
   *  double injects one (test/helpers/memory-lock-double.ts). */
  static primaryStore = memoryLockDouble();
  getId() { return (this as any).id; }
  async get(target?: any) {
    const id = typeof target === "string" ? target : target?.id ?? (this as any).id;
    return memoryStore.get(id) ?? null;
  }
  static async get(id: any) {
    return memoryStore.get(typeof id === "string" ? id : id?.id) ?? null;
  }
  // Harper PUT semantics: the stored row IS the content (full replacement).
  // With a transaction context (the shared-write scope Memory.put's `_reindex`
  // re-PUT runs in), the write is STAGED on that transaction and lands only on
  // commit — so a committed-row confirmation read BEFORE the commit (a fresh
  // context, flair#2441/flair#2450) sees the PRE-write committed row, exactly as
  // the real Harper fresh-context read does. Without this, the fake would let
  // the confirmation read the writer's OWN staged row and misjudge a legitimate
  // re-PUT whose declared fields changed.
  static async put(content: any, ctx?: any) {
    const txn = ctx?.transaction;
    if (txn && txn.open === 1) txn.staged.set(content.id, { ...content });
    else memoryStore.set(content.id, { ...content });
    return undefined;
  }
  async put(content: any, ctx?: any) {
    const txn = ctx?.transaction;
    if (txn && txn.open === 1) txn.staged.set(content.id, { ...content });
    else memoryStore.set(content.id, { ...content });
  }
  search() {
    async function* gen() { for (const r of memoryStore.values()) yield r; }
    return gen();
  }
  // The admin reindex job scans the table through the class.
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

const { Memory, buildReindexRow } = await import("../../resources/Memory.ts");

(globalThis as any).transaction = (ctx: any, cb: (txn: any) => any) => {
  if (ctx?.transaction && ctx.transaction.open === 1) return cb(ctx.transaction);
  // The start time a write-back keeps, as Harper's read handle exposes it.
  const readTxn = { getTimestamp: () => 1_700_000_000_000 };
  const txn: any = {
    open: 1, saveCommits: false, staged: new Map<string, any>(),
    getReadTxn: () => readTxn,
    abort() { this.open = 0; },
    commit() { this.open = 0; for (const [id, row] of this.staged) memoryStore.set(id, row); },
  };
  const c = ctx && typeof ctx === "object" ? ctx : {};
  c.transaction = txn;
  // Harper commits (or aborts) the owned transaction when the callback settles;
  // the staged writes land only then.
  return Promise.resolve(cb(txn)).then(
    (r) => { txn.commit(); return r; },
    (e) => { txn.abort(); throw e; },
  );
};

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const FROM = "2026-01-01T00:00:00.000Z";

async function reindex(body: Record<string, unknown>): Promise<any> {
  const r: any = new (Memory as any)();
  r.id = body.id;
  r.getContext = () => undefined; // internal caller: the admin gate passes
  return r.put({ ...body, _reindex: true });
}

const skill = () => ({
  id: "sk", agentId: "alice", content: "do x", trigger: "when x", tags: ["skill"], durability: "persistent",
  visibility: "shared", skillSubjectId: "sk", expiresAt: PAST, validFrom: FROM,
});
const plain = () => ({ id: "pm", agentId: "alice", content: "a note", durability: "standard", visibility: "private" });

beforeEach(() => {
  memoryStore = new Map();
  memoryStore.set("sk", skill());
  memoryStore.set("pm", plain());
});

const status = (res: unknown) => (res instanceof Response ? res.status : 200);

describe("_reindex protected payload and archival fields", () => {
  for (const [field, value] of [["archivedAt", FUTURE], ["archivedBy", "mallory"]] as const) {
    test(`a skill's changed ${field} is refused without changing the stored row`, async () => {
      const stored = { ...skill(), archived: true, archivedAt: PAST, archivedBy: "alice" };
      memoryStore.set(stored.id, stored);
      const result = await reindex({ ...stored, [field]: value });
      expect(status(result)).toBe(409);
      expect(await result.json()).toMatchObject({ error: "reindex_would_change_row" });
      expect(memoryStore.get(stored.id)).toEqual(stored);
    });
  }

  for (const [field, value] of [
    ["content", "rewritten"], ["tags", ["other-tag"]], ["metadata", { source: "other" }], ["durability", "persistent"],
  ] as const) {
    test(`a plain row's changed ${field} is refused without changing the stored row`, async () => {
      const stored = { ...plain(), tags: ["note"], metadata: { source: "original" } };
      memoryStore.set(stored.id, stored);
      const result = await reindex({ ...stored, [field]: value });
      expect(status(result)).toBe(409);
      expect(await result.json()).toMatchObject({ error: "reindex_would_change_row" });
      expect(memoryStore.get(stored.id)).toEqual(stored);
    });
  }

  for (const row of [skill, plain]) {
    test(`a same-values ${row.name} re-PUT succeeds`, async () => {
      const stored = { ...row(), tags: row === skill ? ["skill"] : ["note"], metadata: { source: "original" }, archived: true, archivedAt: PAST, archivedBy: "alice" };
      memoryStore.set(stored.id, stored);
      const body = JSON.parse(JSON.stringify(stored));
      expect(status(await reindex(body))).toBe(200);
      expect(memoryStore.get(stored.id)).toMatchObject(stored);
    });
  }
});

describe("_reindex cannot revive an expired skill", () => {
  test("a body that supplies a new expiresAt is refused", async () => {
    expect(status(await reindex({ ...skill(), expiresAt: FUTURE }))).toBe(409);
    expect(memoryStore.get("sk").expiresAt).toBe(PAST);
  });

  test("a body that omits expiresAt keeps the stored value", async () => {
    const { expiresAt: _drop, ...body } = skill();
    expect(status(await reindex(body))).toBe(200);
    expect(memoryStore.get("sk").expiresAt).toBe(PAST);
  });

  test("a body that supplies a new validFrom is refused; an omitted one is kept", async () => {
    expect(status(await reindex({ ...skill(), validFrom: FUTURE }))).toBe(409);
    const { validFrom: _drop, ...body } = skill();
    expect(status(await reindex(body))).toBe(200);
    expect(memoryStore.get("sk").validFrom).toBe(FROM);
  });
});

describe("_reindex cannot turn a plain memory into a skill", () => {
  test("a body that adds the skill tag is refused", async () => {
    expect(status(await reindex({ ...plain(), tags: ["skill"], content: "now a skill" }))).toBe(409);
    expect(memoryStore.get("pm")).toEqual(plain());
  });

  for (const [field, value] of [["skillSubjectId", "pm"], ["supersedes", "other"], ["validTo", PAST]] as const) {
    test(`a body that supplies ${field} is refused`, async () => {
      expect(status(await reindex({ ...plain(), [field]: value }))).toBe(409);
      expect(memoryStore.get("pm")).toEqual(plain());
    });
  }

  test("a bookkeeping re-PUT of the plain memory still succeeds", async () => {
    expect(status(await reindex(plain()))).toBe(200);
    expect(memoryStore.get("pm").content).toBe("a note");
  });
});


test("a partial plain-memory reindex retains lineage and lifecycle fields", async () => {
  const protectedFields = { supersedes: "old", validTo: PAST, skillSubjectId: "subject", validFrom: FROM, expiresAt: PAST, archived: true, archivedAt: PAST, archivedBy: "alice" };
  memoryStore.set("pm", { ...plain(), ...protectedFields });
  expect(status(await reindex(plain()))).toBe(200);
  expect(memoryStore.get("pm")).toMatchObject(protectedFields);
});


describe("_reindex declared fields", () => {
  for (const [field, storedValue, changedValue] of [
    ["summary", "original", "changed"],
    ["subject", "original", "changed"],
    ["entities", ["original"], ["changed"]],
    ["parentId", "original", "changed"],
    ["derivedFrom", ["original"], ["changed"]],
    ["source", "original", "changed"],
    ["type", "original", "changed"],
    ["sessionId", "original", "changed"],
    ["lastReflected", PAST, FUTURE],
    ["createdAt", PAST, FUTURE],
    ["_safetyFlags", ["original"], ["changed"]],
  ] as const) {
    test(`declared drift ${field}`, async () => {
      for (const row of [skill, plain]) {
        const stored = { ...row(), [field]: storedValue };
        memoryStore.set(stored.id, stored);
        const result = await reindex({ ...stored, [field]: changedValue });
        expect(status(result)).toBe(409);
        expect(await result.json()).toEqual({
          error: "reindex_would_change_row",
          message: `the _reindex re-PUT may not change '${field}'`,
        });
        expect(memoryStore.get(stored.id)).toEqual(stored);
      }
    });
  }

  const bookkeepingFields = new Set(["embedding", "embeddingModel", "contentHash", "retrievalCount", "lastRetrieved", "usageCount"]);
  const inheritedFieldValue = (field: string): any => {
    switch (field) {
      case "id": return "pm";
      case "agentId": return "alice";
      case "content": return "a note";
      case "visibility": return "private";
      case "durability": return "standard";
      case "tags": return ["note"];
      case "derivedFrom": return ["pm"];
      case "entities": return ["entity"];
      case "_safetyFlags": return ["flag"];
      case "archived": return true;
      case "metadata": return '{"k":"v"}';
      case "meta": return { seq: 1 };
      case "createdAt":
      case "updatedAt":
      case "lastReflected":
      case "archivedAt":
      case "expiresAt":
      case "validFrom":
      case "validTo":
      case "promotedAt":
      case "_syncedAt": return PAST;
      default: return "value";
    }
  };

  for (const field of DECLARED_MEMORY_ATTRIBUTES) {
    if (bookkeepingFields.has(field)) continue;
    test(`a body repeating an inherited ${field} is refused`, () => {
      const value = inheritedFieldValue(field);
      const owned: any = { ...plain() };
      delete owned[field];
      const stored = Object.assign(Object.create({ [field]: value }), owned);
      expect(field in stored).toBe(true);
      expect(Object.hasOwn(stored, field)).toBe(false);
      const result = buildReindexRow({ ...plain(), [field]: value, _reindex: true }, stored);
      expect(result).toEqual({
        status: 409,
        error: "reindex_would_change_row",
        message: `the _reindex re-PUT may not change '${field}'`,
      });
    });
  }

  test("bookkeeping changes return 200", async () => {
    memoryStore.set("pm", { ...plain(), createdAt: PAST, embedding: [0, 1, 0, 0], embeddingModel: "model-a" });
    const bookkeeping = { embedding: [1, 0, 0, 0], embeddingModel: "mock-embedding-model", contentHash: "hash", retrievalCount: 2, lastRetrieved: FUTURE, usageCount: 3 };
    expect(status(await reindex({ ...plain(), ...bookkeeping }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject(bookkeeping);
  });
});


test("declared schema defaults to refusal", async () => {
  const bookkeeping = new Set(["embedding", "embeddingModel", "contentHash", "retrievalCount", "lastRetrieved", "usageCount"]);
  for (const field of DECLARED_MEMORY_ATTRIBUTES) {
    if (bookkeeping.has(field)) continue;
    const stored = { ...plain(), [field]: field === "id" ? "pm" : "original" };
    memoryStore.set("pm", stored);
    const resource: any = new (Memory as any)();
    resource.id = "pm";
    resource.getContext = () => undefined;
    const result = await resource.put({ ...stored, [field]: "changed", _reindex: true });
    expect(status(result), field).toBe(field === "id" ? 400 : 409);
    if (field !== "id") expect(await result.json()).toEqual({
      error: "reindex_would_change_row",
      message: `the _reindex re-PUT may not change '${field}'`,
    });
    expect(memoryStore.get("pm"), field).toEqual(stored);
  }
});

describe("_reindex object meta", () => {
  const storedMeta = () => ({ seq: 1, sessionId: "s", origin: { host: "host-a", pid: 7 } });

  test("an object meta with reordered keys at both levels succeeds", async () => {
    const stored = { ...plain(), meta: storedMeta() };
    memoryStore.set("pm", stored);
    const reordered = { ...plain(), meta: { origin: { pid: 7, host: "host-a" }, sessionId: "s", seq: 1 } };
    expect(JSON.stringify(reordered.meta)).not.toBe(JSON.stringify(stored.meta));
    expect(status(await reindex(reordered))).toBe(200);
  });

  for (const [name, meta] of [
    ["a changed value", { ...storedMeta(), seq: 2 }],
    ["an omitted value", { seq: 1, origin: { host: "host-a", pid: 7 } }],
    ["a changed nested value", { ...storedMeta(), origin: { host: "host-a", pid: 8 } }],
  ] as const) {
    test(`an object meta with ${name} is refused and storage is unchanged`, async () => {
      const stored = { ...plain(), meta: storedMeta() };
      memoryStore.set("pm", stored);
      const result = await reindex({ ...plain(), meta });
      expect(status(result)).toBe(409);
      expect(await result.json()).toEqual({
        error: "reindex_would_change_row",
        message: "the _reindex re-PUT may not change 'meta'",
      });
      expect(memoryStore.get("pm")).toEqual({ ...plain(), meta: storedMeta() });
    });
  }
});

describe("_reindex bookkeeping", () => {
  const stored = {
    ...plain(), summary: "summary", subject: "subject", entities: ["entity"], derivedFrom: ["source"], _safetyFlags: ["flag"], createdAt: PAST, updatedAt: PAST,
    contentHash: "hash", retrievalCount: 2, lastRetrieved: FROM, usageCount: 3,
    embedding: [1, 0, 0, 0], embeddingModel: "model-a",
  };
  const replacement = { embedding: [0, 1, 0, 0], embeddingModel: "model-b" };

  beforeEach(() => {
    memoryStore.set("pm", structuredClone(stored));
  });

  test("id-only reindex keeps bookkeeping and the embedding pair", async () => {
    expect(status(await reindex({ id: "pm" }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject(stored);
    expect(status(await reindex(structuredClone(stored)))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject(stored);
  });

  test("a supplied pair replaces the stored pair", async () => {
    expect(status(await reindex({ id: "pm", ...replacement }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject({ ...stored, ...replacement });
  });

  test("supplied counters, hash and retrieval time replace stored values", async () => {
    const bookkeeping = { contentHash: "new-hash", retrievalCount: 5, lastRetrieved: FUTURE, usageCount: 7 };
    expect(status(await reindex({ id: "pm", ...bookkeeping }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject({ ...stored, ...bookkeeping });
  });

  for (const [field, partner] of [["embedding", "embeddingModel"], ["embeddingModel", "embedding"]] as const) {
    test(`changing ${field} without ${partner} is refused`, async () => {
      for (const value of [replacement[field], null]) {
        const result = await reindex({ id: "pm", [field]: value });
        expect(status(result)).toBe(409);
        expect(await result.json()).toEqual({
          error: "reindex_would_change_row",
          message: `the _reindex re-PUT may not change '${field}' without '${partner}'`,
        });
        expect(memoryStore.get("pm")).toEqual(stored);
      }
    });

    test(`echoing ${field} keeps the pair`, async () => {
      expect(status(await reindex({ id: "pm", [field]: structuredClone(stored[field]) }))).toBe(200);
      expect(memoryStore.get("pm")).toMatchObject(stored);
    });

    for (const initial of ["absent", "null"] as const) {
      test(`both stored values must be null or absent to add ${field} alone (initially ${initial})`, async () => {
        const row = { ...plain(), createdAt: PAST };
        memoryStore.set("pm", initial === "absent" ? row : { ...row, embedding: null, embeddingModel: null });
        expect(status(await reindex({ id: "pm", [field]: replacement[field] }))).toBe(200);
        const afterFirst = structuredClone(memoryStore.get("pm"));
        expect(afterFirst[field]).toEqual(replacement[field]);
        if (initial === "absent") expect(Object.hasOwn(afterFirst, partner)).toBe(false);
        else expect(afterFirst[partner]).toBeNull();

        const result = await reindex({ id: "pm", [partner]: replacement[partner] });
        expect(status(result)).toBe(409);
        expect(await result.json()).toEqual({
          error: "reindex_would_change_row",
          message: `the _reindex re-PUT may not change '${partner}' without '${field}'`,
        });
        expect(memoryStore.get("pm")).toStrictEqual(afterFirst);
      });
    }
  }

  test("an empty vector echoes a stored null embedding and keeps the model", async () => {
    const row = { ...stored, embedding: null };
    memoryStore.set("pm", structuredClone(row));
    expect(status(await reindex({ id: "pm", embedding: [] }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject(row);
  });

  test("a stored empty vector with a null model accepts either field alone", async () => {
    for (const field of ["embedding", "embeddingModel"] as const) {
      memoryStore.set("pm", { ...structuredClone(stored), embedding: [], embeddingModel: null });
      expect(status(await reindex({ id: "pm", [field]: replacement[field] }))).toBe(200);
      expect(memoryStore.get("pm")).toMatchObject({ ...stored, embedding: null, embeddingModel: null, [field]: replacement[field] });
    }
  });

  test("two nulls clear the pair", async () => {
    const cleared = { embedding: null, embeddingModel: null };
    expect(status(await reindex({ id: "pm", ...cleared }))).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject({ ...stored, ...cleared });
  });

  test("a null or empty stored token is replaced with a nonempty token and an empty vector becomes null", async () => {
    for (const instanceToken of [null, ""]) {
      memoryStore.set("pm", { ...stored, instanceToken });
      expect(status(await reindex({ id: "pm", embedding: [], embeddingModel: null }))).toBe(200);
      const row = memoryStore.get("pm");
      expect(row.instanceToken).toBeString();
      expect(row.instanceToken.length).toBeGreaterThan(0);
      expect(row.embedding).toBeNull();
    }
  });
});

describe("_reindex field presence", () => {
  for (const field of ["meta", "metadata"] as const) {
    test(`a body ${field}:null over a row with no ${field} is refused and adds none`, async () => {
      expect(Object.hasOwn(plain(), field)).toBe(false);
      const result = await reindex({ ...plain(), [field]: null });
      expect(status(result)).toBe(409);
      expect(await result.json()).toEqual({
        error: "reindex_would_change_row",
        message: `the _reindex re-PUT may not change '${field}'`,
      });
      expect(Object.hasOwn(memoryStore.get("pm"), field)).toBe(false);
    });
  }

  for (const field of ["meta", "metadata"] as const) {
    test(`a body ${field}:null over a row with an inherited ${field}:null is refused and adds no own ${field}`, async () => {
      const stored = Object.assign(Object.create({ [field]: null }), plain());
      expect(field in stored).toBe(true);
      expect(Object.hasOwn(stored, field)).toBe(false);
      memoryStore.set("pm", stored);
      const result = await reindex({ ...plain(), [field]: null });
      expect(status(result)).toBe(409);
      expect(await result.json()).toEqual({
        error: "reindex_would_change_row",
        message: `the _reindex re-PUT may not change '${field}'`,
      });
      expect(Object.hasOwn(memoryStore.get("pm"), field)).toBe(false);
      expect(memoryStore.get("pm")).toEqual(plain());
    });

    test(`a body ${field}:null over a row with an own ${field}:null succeeds and keeps it`, async () => {
      const stored = { ...plain(), [field]: null };
      memoryStore.set("pm", stored);
      const result = await reindex({ ...plain(), [field]: null });
      expect(status(result)).toBe(200);
      const after = memoryStore.get("pm");
      expect(Object.hasOwn(after, field)).toBe(true);
      expect(after[field]).toBeNull();
    });

    test(`a body with no ${field} over a row with an own ${field}:null succeeds and keeps it`, async () => {
      const stored = { ...plain(), [field]: null };
      memoryStore.set("pm", stored);
      const result = await reindex(plain());
      expect(status(result)).toBe(200);
      const after = memoryStore.get("pm");
      expect(Object.hasOwn(after, field)).toBe(true);
      expect(after[field]).toBeNull();
    });
  }

  test("a body with no meta over a row with no meta succeeds and adds none", async () => {
    expect(Object.hasOwn(plain(), "meta")).toBe(false);
    const result = await reindex(plain());
    expect(status(result)).toBe(200);
    expect(Object.hasOwn(memoryStore.get("pm"), "meta")).toBe(false);
  });

  test("a body whose meta equals the stored one succeeds and keeps the stored meta", async () => {
    const stored = { ...plain(), meta: { seq: 1, sessionId: "s" } };
    memoryStore.set("pm", stored);
    const result = await reindex({ ...plain(), meta: { seq: 1, sessionId: "s" } });
    expect(status(result)).toBe(200);
    expect(memoryStore.get("pm")).toMatchObject(stored);
  });
});

describe("_reindex keeps an omitted non-null protected value", () => {
  test("a body that omits an own meta keeps the stored nested value", async () => {
    const stored = { ...plain(), meta: { a: { b: [1, 2] }, c: "x" } };
    const snapshot = structuredClone(stored.meta);
    memoryStore.set("pm", stored);
    const result = await reindex(plain());
    expect(status(result)).toBe(200);
    const after = memoryStore.get("pm");
    expect(Object.hasOwn(after, "meta")).toBe(true);
    expect(after.meta).toEqual(snapshot);
  });

  test("a body that omits an own metadata keeps the stored serialized value", async () => {
    const stored = { ...plain(), metadata: '{"k":"v","n":[1,2]}' };
    const snapshot = structuredClone(stored.metadata);
    memoryStore.set("pm", stored);
    const result = await reindex(plain());
    expect(status(result)).toBe(200);
    const after = memoryStore.get("pm");
    expect(Object.hasOwn(after, "metadata")).toBe(true);
    expect(after.metadata).toEqual(snapshot);
  });
});

test("the in-repo reindex job re-PUTs a row with no meta without adding one", async () => {
  const { MemoryReindex } = await import("../../resources/MemoryReindex.ts");
  memoryStore.set("pm", plain());
  const job: any = new (MemoryReindex as any)();
  job.getContext = () => ({ request: { headers: new Headers({ "x-tps-agent": "admin" }) } });
  const result = await job.post({ batchSize: 10 });
  expect(result.stats.reindexed).toBe(2);
  expect(Object.hasOwn(memoryStore.get("pm"), "meta")).toBe(false);
});

test("anonymous reindex is refused", async () => {
  const resource: any = new (Memory as any)();
  resource.id = "pm";
  resource.getContext = () => ({ request: { headers: new Headers() } });
  const result = await resource.put({ ...plain(), retrievalCount: 2, _reindex: true });
  expect(status(result)).toBe(401);
  expect(memoryStore.get("pm")).toEqual(plain());
});
