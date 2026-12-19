/**
 * agent-key-register-read-failure-3452.test.ts — flair#3452, ruling 4b.
 *
 * A first `table.get` that throws during POST /AgentKeyRegister is an
 * unreadable row, so the handler answers 503 `registration_unavailable` and
 * leaves the Agent row (still pending), the audit table and the OrgEvent table
 * untouched. Isolated: `harper` and the surrounding collaborators are mocked,
 * and the handler is driven directly.
 */
import { describe, expect, test, mock } from "bun:test";

/** Everything the handler touches, observable. */
const state = {
  row: { id: "agent-a", publicKey: "pending", status: "active", kind: "agent" },
  updates: [] as unknown[],
  auditPuts: [] as unknown[],
  eventPuts: [] as unknown[],
};

const table = {
  primaryStore: {},
  get: async (): Promise<never> => { throw new Error("table read failed"); },
  update: async (...args: unknown[]) => { state.updates.push(args); },
};
const audit = {
  put: async (...args: unknown[]) => { state.auditPuts.push(args); },
};
const events = {
  put: async (...args: unknown[]) => { state.eventPuts.push(args); },
};

mock.module("harper", () => ({
  Resource: class {},
  databases: { flair: { Agent: table, AgentKeyRegistration: audit, OrgEvent: events } },
}));
mock.module("../../resources/agent-auth.js", () => ({
  resolveAgentAuth: async () => ({ kind: "agent", agentId: "admin", isAdmin: true }),
}));
mock.module("../../resources/key-lock.js", () => ({
  withKeyLock: async (_store: unknown, _key: unknown, fn: () => Promise<unknown>) => ({ kind: "done", value: await fn() }),
}));
mock.module("../../resources/request-transaction.js", () => ({
  withOwnedTransaction: async (_ctx: unknown, fn: (txn: unknown) => Promise<unknown>) => fn({}),
}));
mock.module("../../resources/instance-identity.js", () => ({
  localInstanceId: async () => "inst-local",
}));

const { AgentKeyRegister } = await import("../../resources/AgentKeyRegister.ts");
const { PENDING_PUBLIC_KEY, REGISTRATION_UNAVAILABLE } = await import("../../src/lib/agent-key-register.js");

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64url");

describe("flair#3452 — a failed first registration read changes nothing", () => {
  test("a thrown table.get answers 503 registration_unavailable and stages no write", async () => {
    const before = { ...state.row };
    const route = new AgentKeyRegister();
    (route as any).getContext = () => ({
      request: {
        headers: new Headers({ authorization: "Basic creds" }),
        user: { username: "admin" },
      },
    });
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    let response: Response;
    try {
      response = await route.post({ agentId: "agent-a", publicKey: KEY });
    } finally {
      console.error = original;
    }

    expect(response.status).toBe(503);
    const body = await response.json() as any;
    expect(body.error).toBe(REGISTRATION_UNAVAILABLE);
    expect(state.row).toEqual(before);
    expect(state.row.publicKey).toBe(PENDING_PUBLIC_KEY);
    expect(state.updates).toEqual([]);
    expect(state.auditPuts).toEqual([]);
    expect(state.eventPuts).toEqual([]);
  });
});
