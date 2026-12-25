/**
 * agent-id-rule-resource-2359.test.ts — flair#2359.
 *
 * Tests cover some IDs outside the AgentSeed rule on Agent POST, PUT and PATCH.
 *
 * Same mocking technique as test/unit/agent-originator-instance.test.ts: mock
 * harper so resources/Agent.ts loads outside a real Harper runtime. Isolated so
 * it owns its `harper` mock with no collision with the unit lane's process.
 */
import { describe, it, expect, beforeEach, mock } from "bun:test";
import { agentVerbDouble, type AgentVerbDouble } from "../helpers/agent-verb-double";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";

let agentStore: Map<string, any>;
let verbDouble: AgentVerbDouble;
let instanceRow: any = null;

class BaseAgent {
  // A PATCH asks the table for its declared fields and its validator (resources/write-field-types.ts); none is declared here.
  static attributes: unknown[] = [];
  validate() {}
  async post(content: any) {
    const id = content.id ?? `agent-${Math.random().toString(36).slice(2)}`;
    content.id = id;
    const rec = { ...content };
    agentStore.set(id, rec);
    return rec;
  }
  getId() { return (this as any)._targetId; }
  async put(content: any) {
    const id = this.getId() ?? content.id;
    const rec = { ...content, id };
    // A PUT writes under the id's lock in an owned transaction
    // (resources/agent-verb-write.ts); this double stages the row through the
    // suite's transaction, which applies it when the callback settles.
    verbDouble.stage(id, rec);
    return rec;
  }
  static primaryStore: Record<string, any>;
  async get(target?: any) {
    const id = typeof target === "string" ? target : (target?.id ?? (this as any)._targetId);
    return agentStore.get(id) ?? null;
  }
  async patch(content: any) {
    const id = content?.id ?? (this as any)._targetId;
    const merged = { ...(agentStore.get(id) ?? {}), ...content };
    verbDouble.stage(id, merged);
    return { ...merged };
  }
  static async get(id: any) {
    return agentStore.get(id) ?? null;
  }
}

const databasesMock = {
  flair: {
    Agent: BaseAgent,
    Instance: {
      search: () => {
        async function* gen() {
          if (instanceRow) yield instanceRow;
        }
        return gen();
      },
    },
  },
};

mock.module("harper", () => ({ server: { http: () => {}, getUser: async () => null }, databases: databasesMock, Resource: class {} }));

const { Agent } = await import("../../resources/Agent.ts");
const { _resetLocalInstanceIdCacheForTests } = await import("../../resources/instance-identity.ts");

function makeAgent(ctxRequest: any) {
  const a: any = new (Agent as any)();
  a.getContext = () => ({ request: ctxRequest });
  return a;
}
const adminCtx = { tpsAgent: "agent-admin", tpsAgentIsAdmin: true };

/** The agent-ID rule the fix enforces. */
const OUT_OF_RULE = "bad.id"; // a dot is not in [A-Za-z0-9_-]

beforeEach(() => {
  agentStore = new Map();
  instanceRow = { id: "flair_local_test" };
  _resetLocalInstanceIdCacheForTests();
  // Both write paths take the id's lock, read the row and its version through
  // the store's `getEntry`, and stage one operation into an owned transaction.
  verbDouble = agentVerbDouble(agentStore);
  BaseAgent.primaryStore = verbDouble.store;
  (globalThis as any).transaction = verbDouble.transaction;
});

describe("flair#2359 — Agent collection POST refuses an id outside the shared rule, storing nothing", () => {
  it("POST with an out-of-rule body id: 400 with the named error and no row written", async () => {
    const a = makeAgent(adminCtx);
    const res: any = await a.post({ id: OUT_OF_RULE, name: "Bad" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_agent_id");
    expect(agentStore.size).toBe(0);
  });

  it("POST with an over-long id (65 chars) is refused too", async () => {
    const a = makeAgent(adminCtx);
    const res: any = await a.post({ id: "a".repeat(65), name: "TooLong" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect(agentStore.size).toBe(0);
  });

  it("POST with an unsafe numeric id is refused 400 with the string remedy, storing nothing", async () => {
    const a = makeAgent(adminCtx);
    const unsafe = Number("9007199254740993"); // rounds to 9007199254740992
    expect(Number.isSafeInteger(unsafe)).toBe(false);
    const res: any = await a.post({ id: unsafe, name: "Unsafe" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_agent_id",
      message: "send the agent id as a string",
    });
    expect(agentStore.size).toBe(0);
  });

  it("POST with a conforming id still creates the row (the guard is not over-broad)", async () => {
    const a = makeAgent(adminCtx);
    const res: any = await a.post({ id: "good_id-1", name: "Good" });
    expect(res instanceof Response).toBe(false);
    expect(agentStore.get("good_id-1")).toBeDefined();
  });
});

describe("flair#2359 — Agent PUT refuses an id outside the shared rule, storing nothing", () => {
  it("PUT to a NEW id outside the rule: 400 named error, no row", async () => {
    const a: any = makeAgent(adminCtx);
    a._targetId = OUT_OF_RULE;
    const res: any = await a.put({ name: "Bad" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_agent_id");
    expect(agentStore.size).toBe(0);
  });

  it("PUT with only a body id outside the rule (in-process): 400, no row", async () => {
    const a: any = makeAgent(adminCtx);
    const res: any = await a.put({ id: OUT_OF_RULE, name: "Bad" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect(agentStore.size).toBe(0);
  });
});

describe("flair#2359 — Agent POST distinguishes an omitted id from a supplied null", () => {
  it("POST with an explicit id: null is refused 400 (invalid_agent_id), storing nothing", async () => {
    const a = makeAgent(adminCtx);
    const res: any = await a.post({ id: null, name: "NullId" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_agent_id",
      message: "invalid agent id null: an agent id must match ^[a-zA-Z0-9_-]{1,64}$ (1-64 characters: A-Z, a-z, 0-9, _ or -)",
    });
    expect(agentStore.size).toBe(0);
  });

  it("POST with no id key is left to Harper to generate one (not refused)", async () => {
    const a = makeAgent(adminCtx);
    const res: any = await a.post({ name: "Generated" });
    expect(res instanceof Response).toBe(false);
    expect(agentStore.size).toBe(1);
  });
});

describe("flair#2359 — Agent PATCH refuses an id outside the shared rule, storing nothing", () => {
  it("PATCH whose URL target has no stored row and is out of rule: 400 named error, no row", async () => {
    const a: any = makeAgent(adminCtx);
    a._targetId = OUT_OF_RULE;
    const res: any = await a.patch({ displayName: "Bad" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_agent_id");
    expect(agentStore.size).toBe(0);
  });
});

describe("guarded home refusal messages", () => {
  async function withTransactionMock(work: () => Promise<void>): Promise<void> {
    const globals = globalThis as any;
    const saved = globals.transaction;
    // The guarded write reads the row and its version through an owned
    // transaction, so it needs the double that supplies one.
    globals.transaction = verbDouble.transaction;
    try {
      await work();
    } finally {
      globals.transaction = saved;
    }
  }

  it("a failed Instance read reports that a canonical row could not be confirmed", async () => {
    const saved = databasesMock.flair.Instance.search;
    databasesMock.flair.Instance.search = () => { throw new Error("read failed"); };
    try {
      await withTransactionMock(async () => {
        const res = await makeAgent(undefined).patch({ id: "known-id", flairStampHome: true });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: "agent_home_stamp_no_instance",
          message: "could not confirm a single canonical Instance row to stamp as the home; the row was not written",
        });
        expect(agentStore.size).toBe(0);
      });
    } finally {
      databasesMock.flair.Instance.search = saved;
    }
  });

  it("a stored home with an unresolved local ID reports a differing home", async () => {
    instanceRow = null;
    const row = { id: "known-id", name: "Known", publicKey: "test-key", createdAt: "2026-01-01", originatorInstanceId: "stored-home" };
    agentStore.set(row.id, row);
    const table = databasesMock.flair.Agent as any;
    table.update = async () => { throw new Error("unexpected write"); };
    try {
      await withTransactionMock(async () => {
        const res = await makeAgent(undefined).patch({ id: row.id, flairPrincipalWriteBack: true });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: "originator_instance_immutable",
          message: "originator_instance_immutable: the stored home differs from the resolved local ID; refusing to change it",
        });
        expect(agentStore.get(row.id)).toEqual(row);
      });
    } finally {
      delete table.update;
    }
  });

  it("an absent row reports that a stored row could not be confirmed", async () => {
    const table = databasesMock.flair.Agent as any;
    table.update = async () => { throw new Error("unexpected write"); };
    try {
      await withTransactionMock(async () => {
        const res = await makeAgent(undefined).patch({ id: "known-id", flairPrincipalWriteBack: true });
        expect(res.status).toBe(404);
        expect((await res.json()).message).toBe("agent_principal_write_back_no_row: could not confirm a stored agent row; the write-back was refused and did not re-create it");
        expect(agentStore.size).toBe(0);
      });
    } finally {
      delete table.update;
    }
  });

  it("a missing target does not assert that a stored home differs", async () => {
    const res = await makeAgent(undefined).patch({ flairPrincipalWriteBack: true });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toBe("could not confirm an eligible agent row for write-back; refusing to change it");
  });

  it("an unavailable table writer does not assert that a stored home differs", async () => {
    await withTransactionMock(async () => {
      const res = await makeAgent(undefined).patch({ id: "known-id", flairPrincipalWriteBack: true });
      expect(res.status).toBe(409);
      expect((await res.json()).message).toBe("could not confirm an eligible agent row for write-back; refusing to change it");
    });
  });
});

// flair#2084: in the guarded home stamp and principal write-back, a kind
// refusal found on the row read under the key or the input check comes before
// staging: table.update is never entered. A row that changes after staging is
// refused 409 by the helper's guard.
describe("guarded Agent PATCH paths refuse a kind before staging", () => {
  async function attempt(stored: Record<string, unknown>, body: Record<string, unknown>) {
    agentStore.set(String(stored.id), stored);
    const table = databasesMock.flair.Agent as any;
    let updates = 0;
    table.update = async () => { updates++; };
    const globals = globalThis as any;
    const saved = globals.transaction;
    // The guarded write reads the row and its version through an owned
    // transaction, so it needs the double that supplies one.
    globals.transaction = verbDouble.transaction;
    try {
      const res = await makeAgent(undefined).patch({ id: stored.id, ...body });
      return { status: res.status, error: (await res.json()).error, updates };
    } finally {
      globals.transaction = saved;
      delete table.update;
    }
  }

  for (const flag of ["flairStampHome", "flairPrincipalWriteBack"]) {
    for (const [name, storedKind, suppliedKind, status, error] of [
      ["a stored surface", "surface", undefined, 403, "surface_principal_dormant"],
      ["a supplied surface", undefined, "surface", 400, "invalid_agent_kind"],
      ["a stored surface and a supplied service", "surface", "service", 403, "surface_principal_dormant"],
    ] as const) {
      it(`${flag}: ${name} is refused with nothing staged`, async () => {
        const stored = { id: "known-id", name: "Known", publicKey: "pk", createdAt: "2026-01-01T00:00:00.000Z", ...(storedKind ? { kind: storedKind } : {}) };
        const outcome = await attempt(stored, { [flag]: true, ...(suppliedKind ? { kind: suppliedKind } : {}) });
        expect(outcome).toEqual({ status, error, updates: 0 });
        expect(agentStore.get("known-id")).toEqual(stored);
      });
    }
  }
});
