/**
 * agent-key-register-read-failure-3452.test.ts — flair#3452, ruling 4b.
 *
 * A first `table.get` that throws during POST /AgentKeyRegister is an
 * unreadable row, so the handler answers 503 `registration_unavailable` and
 * leaves the Agent row (still pending), the audit table and the OrgEvent table
 * untouched. The fixture records every id `table.get` is asked for and the read
 * count, throws once on that first read, returns a copy of the pending row on
 * any later read, and applies an `update` to the row this test observes. The
 * handler must ask exactly once, for `agent-a`, and stage no write.
 *
 * flair#3489: a transaction that fails after its writes were handed to the
 * commit has no known outcome. The handler then answers `unconfirmed` and marks
 * the id while it still holds the lock, and refuses the next registration of
 * it; a failure before that point keeps "nothing was changed" and marks nothing.
 * Isolated: `harper` and the surrounding collaborators are mocked, and the
 * handler is driven directly. The write lock is the real one, on a store whose
 * `unlock` records whether the id is marked at that moment.
 */
import { describe, expect, test, mock } from "bun:test";

const SENTINEL = "table read failed (sentinel)";
const state = {
  row: { id: "agent-a", publicKey: "pending", status: "active", kind: "agent" },
  reads: [] as string[],
  updates: [] as unknown[],
  auditPuts: [] as unknown[],
  eventPuts: [] as unknown[],
  firstReadFails: true,
  /** What throws: the owned transaction before its callback or in place of its commit, or the lock's release. */
  fails: null as null | "before the callback" | "at the commit" | "by a changed row at the commit" | "at the release",
  /** Per release of the lock: was the id marked at that moment? */
  markedAtRelease: [] as boolean[],
};

const table = {
  primaryStore: {
    tryLock: () => true,
    unlock: () => {
      state.markedAtRelease.push(agentWriteOutcomeUnknown("agent-a"));
      if (state.fails === "at the release") throw new Error(state.fails);
    },
  },
  get: async (id: string): Promise<Record<string, unknown>> => {
    state.reads.push(String(id));
    if (state.firstReadFails && state.reads.length === 1) throw new Error(SENTINEL);
    return { ...state.row };
  },
  update: async (id: string, patch: Record<string, unknown>) => {
    state.updates.push([id, patch]);
    if (state.firstReadFails) Object.assign(state.row, patch);
  },
};
const audit = {
  validate: () => {},
  put: async (...args: unknown[]) => { state.auditPuts.push(args); },
  get: async (id: string) => state.auditPuts.map(([row]: any) => row).find((row) => row.id === id) ?? null,
};
const events = {
  validate: () => {},
  put: async (...args: unknown[]) => { state.eventPuts.push(args); },
};

mock.module("harper", () => ({
  Resource: class {},
  databases: { flair: { Agent: table, AgentKeyRegistration: audit, OrgEvent: events } },
}));
mock.module("../../resources/agent-auth.js", () => ({
  resolveAgentAuth: async () => ({ kind: "agent", agentId: "admin", isAdmin: true }),
}));
mock.module("../../resources/request-transaction.js", () => ({
  withOwnedTransaction: async (_ctx: unknown, fn: (txn: unknown) => Promise<unknown>) => {
    if (state.fails === "before the callback") throw new Error(state.fails);
    const result = await fn({
      transaction: { open: 1, timestamp: 0, getReadTxn: () => ({ getTimestamp: () => 1_700_000_000_000 }) },
    });
    if (state.fails === "at the commit") throw new Error(state.fails);
    if (state.fails === "by a changed row at the commit") throw new CommittedRowChanged();
    if (state.fails === "at the release") Object.assign(state.row, (state.updates.at(-1) as any)[1]);
    return result;
  },
  keepStartTime: (c: any) => {
    const start = c.transaction.getReadTxn().getTimestamp();
    c.transaction.timestamp = start;
    return start;
  },
}));
mock.module("../../resources/instance-identity.js", () => ({
  localInstanceId: async () => "inst-local",
}));

const { AgentKeyRegister } = await import("../../resources/AgentKeyRegister.ts");
const { PENDING_PUBLIC_KEY, REGISTRATION_UNAVAILABLE } = await import("../../src/lib/agent-key-register.js");

const { agentWriteOutcomeUnknown, resetAgentWriteOutcomeUnknownForTest } = await import("../../resources/agent-write-lock.ts");
const { CommittedRowChanged } = await import("../../resources/write-back.ts");

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64url");

/** POST the registration of agent-a as an administrator, with the handler's error log silenced. */
async function register(): Promise<Response> {
  const route = new AgentKeyRegister();
  (route as any).getContext = () => ({
    request: {
      headers: new Headers({ authorization: "Basic creds" }),
      user: { username: "admin" },
    },
  });
  const original = console.error;
  console.error = () => {};
  try {
    return await route.post({ agentId: "agent-a", publicKey: KEY });
  } finally {
    console.error = original;
  }
}

describe("flair#3452 — a failed first registration read changes nothing", () => {
  test("a thrown first table.get answers 503 registration_unavailable and stages no write", async () => {
    const before = { ...state.row };
    state.reads = [];
    const response = await register();

    expect(response.status).toBe(503);
    const body = await response.json() as any;
    expect(body.error).toBe(REGISTRATION_UNAVAILABLE);
    expect(state.reads).toEqual(["agent-a"]);
    expect(state.row).toEqual(before);
    expect(state.row.publicKey).toBe(PENDING_PUBLIC_KEY);
    expect(state.updates).toEqual([]);
    expect(state.auditPuts).toEqual([]);
    expect(state.eventPuts).toEqual([]);
  });
});

describe("flair#3489 — a registration transaction that fails", () => {
  test("before its commit: nothing was changed, no mark; at its commit: unconfirmed, marked before the lock is released, and the id is refused until the mark is cleared", async () => {
    state.firstReadFails = false;
    for (const [fails, outcome, marked] of [["before the callback", undefined, false], ["at the commit", "unconfirmed", true]] as const) {
      state.fails = fails;
      state.markedAtRelease = [];
      const response = await register();
      expect(state.markedAtRelease, fails).toEqual([marked]);
      expect(response.status, fails).toBe(503);
      const body = await response.json() as any;
      expect(body.error, fails).toBe(REGISTRATION_UNAVAILABLE);
      expect(body.outcome, fails).toBe(outcome);
      expect(String(body.message).includes("nothing was changed"), fails).toBe(!marked);
      expect(agentWriteOutcomeUnknown("agent-a"), fails).toBe(marked);
    }
    state.fails = null;
    state.reads = [];
    const refused = await register();
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as any).error).toBe("write_outcome_unknown");
    expect(state.reads, "a refused registration read the row").toEqual([]);
    resetAgentWriteOutcomeUnknownForTest("agent-a");
  });

  test("by a changed row at its commit: 409 registration_conflict, and no mark", async () => {
    state.firstReadFails = false;
    state.fails = "by a changed row at the commit";
    state.markedAtRelease = [];
    const response = await register();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "registration_conflict", outcome: "conflict" });
    expect(state.markedAtRelease).toEqual([false]);
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(false);
  });

  test("after its commit, when the release of the lock fails: unconfirmed, and the id is marked", async () => {
    state.firstReadFails = false;
    state.fails = "at the release";
    state.markedAtRelease = [];
    const response = await register();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: REGISTRATION_UNAVAILABLE, outcome: "unconfirmed" });
    expect(state.markedAtRelease, "the committed key was read back").toEqual([false]);
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
    resetAgentWriteOutcomeUnknownForTest("agent-a");
  });
});
