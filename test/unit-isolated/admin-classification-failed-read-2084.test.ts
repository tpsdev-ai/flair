/**
 * A failed administrator-classification read in Memory's `_reindex`,
 * ReflectMemories, AutoPromoteCandidates, ConsolidateMemories and
 * MemoryMaintenance (flair#2084): the caller is an annotated agent whose admin
 * flag is false, the request names another agent, and the read of the
 * caller's Agent row fails. Each handler answers 503
 * `principal_policy_unavailable` with Retry-After and makes no call to a
 * recording table (Memory, MemoryCandidate, MemoryGrant, MemoryHostSource,
 * Instance).
 *
 * The read fails through the policy's test-only fault switch at the
 * `admin-classification` layer only. The real handler code runs against
 * recording in-memory tables. Isolated: this file owns its `harper` and
 * embeddings-provider mocks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { memoryLockDouble } from "../helpers/memory-lock-double";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;

mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async () => null,
  getModelId: () => "mock-embedding-model",
  getMode: () => "local",
  EMBEDDING_ENGINE: "gguf",
}));

const CALLER = "agent-a";
const OTHER = "agent-b";
const UNAVAILABLE_MESSAGE =
  "the principal record could not be read, so the request was refused; retry. If this persists, an operator should check that the flair Agent table is readable and look for 'principal policy refused' lines with reason=lookup-failed in the flair server log.";
const FAILED_READ_ANSWER = { status: 503, retryAfter: "5", body: { error: "principal_policy_unavailable", message: UNAVAILABLE_MESSAGE } };

/** The calls a handler made to a recording table: the table, the method and its arguments. */
let touched: { call: string; args: string }[] = [];
const note = (call: string, args: unknown[]) => touched.push({ call, args: JSON.stringify(args) });
const stored = () => ({ id: "mem-b", agentId: OTHER, content: "agent-b note", durability: "standard", visibility: "private" });
const empty = () => (async function* () {})();

class RecordingMemory {
  static primaryStore = memoryLockDouble();
  getId() { return (this as any).id; }
  async get(...args: unknown[]) { note("Memory.get", args); return stored(); }
  static async get(...args: unknown[]) { note("Memory.get", args); return stored(); }
  async put(...args: unknown[]) { note("Memory.put", args); }
  static async put(...args: unknown[]) { note("Memory.put", args); }
  static async update(...args: unknown[]) { note("Memory.update", args); }
  static async delete(...args: unknown[]) { note("Memory.delete", args); return true; }
  search(...args: unknown[]) { note("Memory.search", args); return empty(); }
  static search(...args: unknown[]) { note("Memory.search", args); return empty(); }
}

/** A recording table that holds no rows. */
const table = (name: string) => ({
  get: async (...args: unknown[]) => { note(`${name}.get`, args); return null; },
  search: (...args: unknown[]) => { note(`${name}.search`, args); return empty(); },
  put: async (...args: unknown[]) => { note(`${name}.put`, args); },
  delete: async (...args: unknown[]) => { note(`${name}.delete`, args); return true; },
});

mock.module("harper", () => ({
  databases: {
    flair: {
      Memory: RecordingMemory,
      Agent: { get: async () => null, search: () => empty() },
      MemoryGrant: table("MemoryGrant"),
      MemoryHostSource: table("MemoryHostSource"),
      // The base class of resources/MemoryCandidate.ts.
      MemoryCandidate: Object.assign(class {}, table("MemoryCandidate")),
      Instance: table("Instance"),
    },
  },
  Resource: class {},
  logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
  server: { http: () => {}, getUser: async () => null },
  models: { generate: async () => { throw new Error("no model in this test"); } },
}));

const { Memory } = await import("../../resources/Memory.ts");
const { ReflectMemories } = await import("../../resources/MemoryReflect.ts");
const { AutoPromoteCandidates } = await import("../../resources/AutoPromoteCandidates.ts");
const { ConsolidateMemories } = await import("../../resources/MemoryConsolidate.ts");
const { MemoryMaintenance } = await import("../../resources/MemoryMaintenance.ts");

// Harper's transaction(): runs the callback with an open transaction, so a write a
// handler reaches is recorded rather than refused for want of one.
(globalThis as any).transaction = (ctx: any, cb: (txn: any) => any) => {
  const c = ctx && typeof ctx === "object" ? ctx : {};
  c.transaction ??= { open: 1, abort() { this.open = 0; }, commit() { this.open = 0; } };
  return Promise.resolve(cb(c.transaction));
};

const savedFaultEnv = { enable: process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION, list: process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL };
beforeAll(() => {
  process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = "1";
  process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL = `admin-classification:${CALLER}`;
});
afterAll(() => {
  for (const [key, value] of [["FLAIR_ENABLE_TEST_FAULT_INJECTION", savedFaultEnv.enable], ["FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL", savedFaultEnv.list]] as const) {
    if (value === undefined) delete (process.env as any)[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  touched = [];
});

/** A handler instance bound to the non-admin annotated caller. */
function bound<T>(Cls: new () => T, id?: string): T {
  const r: any = new Cls();
  if (id !== undefined) r.id = id;
  const ctx = { request: { tpsAgent: CALLER, tpsAgentIsAdmin: false } };
  r.getContext = () => ctx;
  return r;
}

/** The handler's answer: status, Retry-After and JSON body for a Response; `{ notAResponse }` for another value, `{ threw }` for a thrown error. */
async function answerOf(call: () => Promise<unknown>): Promise<unknown> {
  let res: unknown;
  try {
    res = await call();
  } catch (err) {
    return { threw: String((err as Error)?.message ?? err) };
  }
  if (!(res instanceof Response)) return { notAResponse: res ?? null };
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json().catch(() => null) };
}

describe("a failed administrator-classification read is the retryable refusal, never an administrator", () => {
  test("admin-read-failure:Memory _reindex of another agent's row", async () => {
    const r: any = bound(Memory, "mem-b");
    const answer = await answerOf(() => r.put({ ...stored(), _reindex: true }));
    expect(answer).toEqual(FAILED_READ_ANSWER); // assertion: the retryable refusal
    expect(touched).toEqual([]); // assertion: no recorded table call, so no reindex write
  });

  test("admin-read-failure:ReflectMemories naming another agent", async () => {
    const r: any = bound(ReflectMemories);
    const answer = await answerOf(() => r.post({ agentId: OTHER }));
    expect(answer).toEqual(FAILED_READ_ANSWER); // assertion: the retryable refusal
    expect(touched).toEqual([]); // assertion: no recorded table call, so no read of the other agent's memories
  });

  test("admin-read-failure:AutoPromoteCandidates naming another agent", async () => {
    const r: any = bound(AutoPromoteCandidates);
    const answer = await answerOf(() => r.post({ agentId: OTHER }));
    expect(answer).toEqual(FAILED_READ_ANSWER); // assertion: the retryable refusal
    expect(touched).toEqual([]); // assertion: no recorded table call, so no sweep of the other agent's candidates
  });

  test("admin-read-failure:ConsolidateMemories naming another agent", async () => {
    const r: any = bound(ConsolidateMemories);
    const answer = await answerOf(() => r.post({ agentId: OTHER }));
    expect(answer).toEqual(FAILED_READ_ANSWER); // assertion: the retryable refusal
    expect(touched).toEqual([]); // assertion: no recorded table call, so no read of the other agent's memories
  });

  test("admin-read-failure:MemoryMaintenance naming another agent", async () => {
    const r: any = bound(MemoryMaintenance);
    const answer = await answerOf(() => r.post({ agentId: OTHER }));
    expect(answer).toEqual(FAILED_READ_ANSWER); // assertion: the retryable refusal
    expect(touched).toEqual([]); // assertion: no recorded table call, so no maintenance of the other agent's rows
  });
});
