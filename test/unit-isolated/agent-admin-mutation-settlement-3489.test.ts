/**
 * agent-admin-mutation-settlement-3489.test.ts — flair#3489 slice 2a: the
 * handler's own settlement path, driven through `AgentAdminMutation.post` with
 * a mocked `harper` and an in-memory Agent table.
 *
 * Each case substitutes the host transaction that `withOwnedTransaction`
 * reaches through `globalThis.transaction`, so the real journal, the real lock
 * and the real handler run. A settlement that rejects after its commit applied
 * must fence the id; a callback that aborts before staging must leave the
 * fence clear; and journal evidence that is not this attempt's own applied
 * entry must not be reported as a confirmed write.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";

type Write = { store: unknown; key: unknown; entry?: { value: any }; commit: (version: number, entry?: any) => void; stagedEntry?: { value: any }; skipped?: boolean; superseded?: boolean };

const rows = new Map<string, any>();
/** Per-case shape of the operation the fake table stages. */
let staged: { key?: unknown; skipped?: boolean; superseded?: boolean; duplicate?: boolean } = {};
const store = {
  tryLock: () => true,
  unlock: () => {},
};

function resetRows(): void {
  rows.clear();
  rows.set("admin-user", { id: "admin-user", role: "admin", status: "active" });
  rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", updatedAt: "2000-01-01T00:00:00.000Z" });
}

mock.module("harper", () => {
  class Resource {
    getContext(): any {
      return {};
    }
  }
  const table: any = {
    primaryStore: store,
    async get(id: string) {
      return rows.get(String(id));
    },
    async update(id: string, fields: Record<string, unknown>, ctx: any) {
      // Harper calls a write's commit while staging it (the journal reads
      // `stagedEntry` there as the observed application) and applies it when
      // the transaction commits; a read inside the transaction still sees the
      // committed row.
      const operation: Write = {
        store,
        key: staged.key ?? id,
        skipped: staged.skipped,
        superseded: staged.superseded,
        entry: { value: { ...rows.get(String(id)) } },
        commit() {
          if (stageApplied) operation.stagedEntry = { value: { ...rows.get(String(id)), ...fields } };
        },
        apply() {
          rows.set(String(id), { ...rows.get(String(id)), ...fields });
        },
      } as Write & { apply: () => void };
      if (typeof ctx?.transaction?.addWrite !== "function") throw new Error("no transaction on the context");
      ctx.transaction.addWrite(operation);
      if (staged.duplicate) ctx.transaction.addWrite({ ...operation, key: staged.key ?? id });
      operation.commit(1, operation.entry);
    },
  };
  const databases: any = { flair: { Agent: table } };
  return { Resource, databases, default: { Resource, databases } };
});

const { AgentAdminMutation } = await import("../../resources/AgentAdminMutation.ts");
const { agentWriteOutcomeUnknown, resetAgentWriteOutcomeUnknownForTest } = await import("../../resources/agent-write-lock.ts");
const { currentWriteJournal } = await import("../../resources/write-journal-context.js");

type Settlement = "commit" | "reject-after-apply";

/**
 * The host transaction. `afterCommit` runs once every staged write applied, so
 * a case can reject settlement or alter the journal's evidence.
 */
function installTransaction(mode: Settlement, afterCommit?: (writes: Write[]) => void, applied = true): void {
  stageApplied = applied;
  (globalThis as any).transaction = async (ctx: any, cb: (txn: any) => Promise<any>) => {
    const writes: Write[] = [];
    const txn: any = {
      open: 1,
      saveCommits: false,
      writes,
      addWrite(write: Write) {
        writes.push(write);
        return true;
      },
      async commit() {
        for (const write of writes as Array<Write & { apply?: () => void }>) write.apply?.();
        afterCommit?.(writes);
        if (mode === "reject-after-apply") throw new Error("settlement rejected after the commit applied");
      },
    };
    const shared = ctx ?? {};
    shared.transaction = txn;
    try {
      const out = await cb(txn);
      await txn.commit();
      return out;
    } finally {
      txn.open = 0;
    }
  };
}

/** The handler as Harper calls it, with an administrator credential on the context. */
async function post(body: any): Promise<{ status: number; body: any }> {
  const headers = new Map([["authorization", "Basic YWRtaW46c2VjcmV0"]]);
  const resource: any = new AgentAdminMutation();
  resource.getContext = () => ({
    request: { headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? "" } },
    user: { username: "admin-user", role: { permission: { super_user: true } } },
  });
  const res: Response = await resource.post(structuredClone(body));
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let stageApplied = true;
const savedTransaction = (globalThis as any).transaction;
resetRows();

afterEach(() => {
  (globalThis as any).transaction = savedTransaction;
  stageApplied = true;
  staged = {};
  resetRows();
  resetAgentWriteOutcomeUnknownForTest("agent-a");
});

describe("the closed command object (B7)", () => {
  test("an own __proto__ key is refused like any other extra field", async () => {
    installTransaction("commit");
    const hostile = JSON.parse('{"op":"status","id":"agent-a","status":"deactivated","__proto__":{"polluted":true}}');
    const refused = await post(hostile);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: "invalid_agent_command" });
    const ordinary = await post({ op: "status", id: "agent-a", status: "deactivated", extra: 1 });
    expect(ordinary.status).toBe(400);
    expect(rows.get("agent-a")?.status).toBe("active");
  });
});

describe("the handler's settlement path (B1)", () => {
  test("a settlement rejection after the commit applied fences the row and recheck recovers it", async () => {
    installTransaction("reject-after-apply");
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toContain("flair principal recheck");
    expect(rows.get("agent-a")?.status, "the write applied and was not undone").toBe("deactivated");
    expect(agentWriteOutcomeUnknown("agent-a"), "the applied write is fenced before unlock").toBe(true);

    const refused = await post({ op: "promote", id: "agent-a", defaultTrustTier: "endorsed" });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe("write_outcome_unknown");
    expect(rows.get("agent-a")?.defaultTrustTier).toBeUndefined();

    installTransaction("commit");
    const cleared = await post({ op: "recheck", id: "agent-a" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.fence_cleared).toBe(true);
    const promoted = await post({ op: "promote", id: "agent-a", defaultTrustTier: "endorsed" });
    expect(promoted.status).toBe(200);
    expect(promoted.body.stored.defaultTrustTier).toBe("endorsed");
  });

  test("a write the journal never saw apply is fenced, not reported as confirmed", async () => {
    // The commit ran but did not record application: the outcome is unproven.
    installTransaction("commit", undefined, false);
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
  });
});

describe("the handler's journal evidence (B2)", () => {
  const cases: Array<[string, { key?: unknown; skipped?: boolean; superseded?: boolean; duplicate?: boolean }]> = [
    ["a numeric key", { key: 7 }],
    ["a different key", { key: "agent-b" }],
    ["a duplicate entry", { duplicate: true }],
  ];

  for (const [label, shape] of cases) {
    test(`${label} is not confirmed, and the command aborts before settlement`, async () => {
      installTransaction("commit");
      staged = shape;
      const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
      expect(response.status).toBe(503);
      expect(response.body.error).toBe("agent_write_unavailable");
      expect(rows.get("agent-a")?.status, "the aborted write did not apply").toBe("active");
      expect(agentWriteOutcomeUnknown("agent-a"), "an abort leaves no fence").toBe(false);
    });
  }

  for (const [label, shape] of [
    ["a skipped entry", { skipped: true }],
    ["a superseded entry", { superseded: true }],
  ] as Array<[string, { skipped?: boolean; superseded?: boolean }]>) {
    test(`${label} fences after settlement instead of confirming`, async () => {
      installTransaction("commit");
      staged = shape;
      const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
      expect(response.status).toBe(503);
      expect(response.body.error).toBe("write_outcome_unknown");
      expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
    });
  }

  test("a substituted entry with the same operation reference fences instead of confirming", async () => {
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
      const original = journal.entries[0];
      journal.entries[0] = { ...original };
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
  });
});
