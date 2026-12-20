/**
 * agent-admin-mutation-settlement-3489.test.ts — flair#3489 slice 2a: the
 * handler's own settlement path, driven through `AgentAdminMutation.post` with
 * a mocked `harper` and an in-memory Agent table.
 *
 * The fake table invokes a staged write's `commit` while staging it; both
 * Harper table versions inspected defer that commit until the transaction
 * commits. The fake also ignores the read context it is handed. A case whose
 * staged evidence is malformed aborts after the staged write is handed to the
 * journal, before settlement. Each case
 * substitutes the host transaction that `withOwnedTransaction` reaches through
 * `globalThis.transaction`, so the real journal, the real lock and the real
 * handler run. The fence is recorded inside `store.unlock()`, so every case
 * observes the marker while the hold is released rather than after the
 * response.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";

type Write = {
  store: unknown;
  key: unknown;
  entry?: { value: any };
  commit: (version: number, entry?: any) => void;
  stagedEntry?: { value: any };
  skipped?: boolean;
  superseded?: boolean;
  apply?: () => void;
};

const rows = new Map<string, any>();
/** Per-case shape of the operation the fake table stages. */
let staged: { key?: unknown; duplicate?: boolean; swapped?: boolean; skipped?: boolean; superseded?: boolean } = {};
/** Per-case read faults: the 1-based call numbers, per id, that throw. */
let getFaults = new Map<string, number[]>();
const getCalls = new Map<string, number>();
let updateThrows = false;
let readThrows = false;
let adminReadHook: (() => Promise<void>) | null = null;
/** Per-case replacement for the row `recheck` reads. */
let recheckRow: (() => any) | null = null;
let fenceAtUnlock: boolean | null = null;
let fenceProbe: (id: string) => boolean = () => false;

const store = {
  tryLock: () => true,
  unlock: () => {
    fenceAtUnlock = fenceProbe("agent-a");
  },
};
const replacementStore = { tryLock: () => true, unlock: () => {} };
let tableStore: unknown = store;

function resetRows(): void {
  rows.clear();
  rows.set("admin-user", { id: "admin-user", role: "admin", status: "active" });
  rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", updatedAt: "2000-01-01T00:00:00.000Z" });
  rows.set("7", { id: "7", kind: "agent", status: "active", updatedAt: "2000-01-01T00:00:00.000Z" });
}

mock.module("harper", () => {
  class Resource {
    getContext(): any {
      return {};
    }
  }
  const table: any = {
    get primaryStore() {
      return tableStore;
    },
    async get(id: string) {
      const text = String(id);
      if (readThrows) throw new Error("the Agent table could not be read");
      const call = (getCalls.get(text) ?? 0) + 1;
      getCalls.set(text, call);
      if (getFaults.get(text)?.includes(call)) throw new Error("the Agent row could not be read");
      if (text === "agent-a" && recheckRow) return recheckRow();
      if (text === "admin-user" && adminReadHook) {
        const hook = adminReadHook;
        adminReadHook = null;
        await hook();
      }
      return rows.get(text);
    },
    async update(id: string, fields: Record<string, unknown>, ctx: any) {
      if (updateThrows) throw new Error("the Agent table refused the update");
      const operation: Write = {
        store: staged.swapped ? replacementStore : store,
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
      };
      if (staged.swapped) tableStore = replacementStore;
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
const { agentWriteOutcomeUnknown, markAgentWriteOutcomeUnknown, resetAgentWriteOutcomeUnknownForTest } = await import(
  "../../resources/agent-write-lock.ts",
);
const { currentWriteJournal } = await import("../../resources/write-journal-context.js");
const { CommittedRowChanged } = await import("../../resources/write-back.ts");
fenceProbe = agentWriteOutcomeUnknown;

type Settlement = "commit" | "reject-after-apply";
let stageApplied = true;

/**
 * The host transaction. `afterCommit` runs once every staged write applied, so
 * a case can reject settlement, throw a typed error, or alter the journal's
 * evidence after the write landed.
 */
function installTransaction(
  mode: Settlement,
  afterCommit?: (writes: Write[]) => void,
  applied = true,
  rejection: () => unknown = () => new Error("settlement rejected after the commit applied"),
): void {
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
        for (const write of writes) write.apply?.();
        afterCommit?.(writes);
        if (mode === "reject-after-apply") throw rejection();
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
  const res: Response = await resource.post(body);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const REMEDY =
  'inspect the principal\'s state, then send an authenticated POST /AgentAdminMutation {"op":"recheck","id":"<id>"} to the worker that answered';

let savedTransaction: any = (globalThis as any).transaction;
resetRows();

afterEach(() => {
  (globalThis as any).transaction = savedTransaction;
  stageApplied = true;
  staged = {};
  getFaults = new Map();
  getCalls.clear();
  updateThrows = false;
  readThrows = false;
  adminReadHook = null;
  recheckRow = null;
  fenceAtUnlock = null;
  tableStore = store;
  resetRows();
  resetAgentWriteOutcomeUnknownForTest("agent-a");
  resetAgentWriteOutcomeUnknownForTest("7");
});

async function expectFencedUnknown(response: { status: number; body: any }): Promise<void> {
  expect(response.status).toBe(503);
  expect(response.body.error).toBe("write_outcome_unknown");
  expect(response.body.remedy).toBe(REMEDY);
  expect(fenceAtUnlock, "the fence is set before the hold is released").toBe(true);
}

/** A fenced id refuses promotion until a recheck clears it, and then permits it. */
async function expectRefusalThenRecheck(id: string): Promise<void> {
  const refused = await post({ op: "promote", id, defaultTrustTier: "endorsed" });
  expect(refused.status).toBe(503);
  expect(refused.body.error).toBe("write_outcome_unknown");
  expect(refused.body.remedy).toBe(REMEDY);
  expect(rows.get(id)?.defaultTrustTier).toBeUndefined();
  installTransaction("commit");
  const cleared = await post({ op: "recheck", id });
  expect(cleared.status).toBe(200);
  expect(cleared.body.fence_cleared).toBe(true);
  const promoted = await post({ op: "promote", id, defaultTrustTier: "endorsed" });
  expect(promoted.status).toBe(200);
  expect(promoted.body.stored.defaultTrustTier).toBe("endorsed");
}

describe("the handler's settlement path (B1)", () => {
  test("a settlement rejection after the commit applied fences before unlock and recheck recovers", async () => {
    installTransaction("reject-after-apply");
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status, "the write applied and was not undone").toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("a settlement rejection with no observed application still fences", async () => {
    installTransaction(
      "reject-after-apply",
      () => {
        const journal = currentWriteJournal();
        if (!journal) throw new Error("no journal under the handler");
        journal.entries.length = 0;
      },
      false,
    );
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("a settlement rejection that lost the sole journal entry fences", async () => {
    installTransaction("reject-after-apply", () => {
      const journal = currentWriteJournal();
      if (!journal) throw new Error("no journal under the handler");
      journal.entries.length = 0;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("a late typed change error after the commit applied fences instead of refusing 409", async () => {
    installTransaction("reject-after-apply", undefined, true, () => new CommittedRowChanged());
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(response.body.error, "a typed error is not proof the write did not land").not.toBe("stored_row_changed");
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("a verification exception after settlement keeps the fence", async () => {
    installTransaction("commit", () => {
      readThrows = true;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    readThrows = false;
    await expectRefusalThenRecheck("agent-a");
  });

  test("a callback that throws before its staged write leaves the fence clear", async () => {
    installTransaction("commit");
    updateThrows = true;
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock, "a proven abort fences nothing").toBe(false);
    expect(rows.get("agent-a")?.status).toBe("active");
    const cleared = await post({ op: "recheck", id: "agent-a" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.fence_cleared).toBe(false);
    updateThrows = false;
    const promoted = await post({ op: "promote", id: "agent-a", defaultTrustTier: "endorsed" });
    expect(promoted.status).toBe(200);
  });
});

describe("the handler's journal evidence (B2)", () => {
  test("a numeric journal key is not the string id, and the command aborts before settlement", async () => {
    installTransaction("commit");
    staged = { key: 7 };
    const response = await post({ op: "status", id: "7", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock, "an abort leaves no fence").toBe(false);
    expect(rows.get("7")?.status, "the aborted write did not apply").toBe("active");
  });

  test("a different key, a duplicate entry and a second store abort before settlement", async () => {
    installTransaction("commit");
    staged = { key: "agent-b" };
    const differentKey = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(differentKey.status).toBe(503);
    expect(differentKey.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock).toBe(false);
    staged = { duplicate: true };
    const duplicate = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(duplicate.status).toBe(503);
    expect(duplicate.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock).toBe(false);
    expect(rows.get("agent-a")?.status).toBe("active");
  });

  test("a store replaced while staging aborts before settlement", async () => {
    installTransaction("commit");
    staged = { swapped: true };
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock).toBe(false);
    expect(rows.get("agent-a")?.status).toBe("active");
  });

  test("a store replaced after the write applied fences at settlement", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.store = replacementStore;
      tableStore = replacementStore;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    tableStore = store;
  });

  test("evidence already skipped or superseded aborts before settlement", async () => {
    installTransaction("commit");
    staged = { skipped: true };
    const skipped = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(skipped.status).toBe(503);
    expect(skipped.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock).toBe(false);
    staged = { superseded: true };
    const superseded = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(superseded.status).toBe(503);
    expect(superseded.body.error).toBe("agent_write_unavailable");
    expect(fenceAtUnlock).toBe(false);
    expect(rows.get("agent-a")?.status).toBe("active");
  });

  test("a write skipped during settlement fences instead of confirming", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.skipped = true;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
  });

  test("a substituted entry with the same operation reference fences instead of confirming", async () => {
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
      journal.entries[0] = { ...journal.entries[0] };
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
  });
});

describe("the handler's lookups (B9)", () => {
  for (const [label, call] of [
    ["the initial read", 1],
    ["the first confirmation", 2],
    ["the second confirmation", 3],
  ] as Array<[string, number]>) {
    test(`a read fault at ${label} refuses agent_lookup_failed without a fence`, async () => {
      installTransaction("commit");
      getFaults.set("agent-a", [call]);
      const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
      expect(response.status).toBe(503);
      expect(response.body.error).toBe("agent_lookup_failed");
      expect(fenceAtUnlock, "a failed read is not an unknown outcome").toBe(false);
      expect(rows.get("agent-a")?.status).toBe("active");
    });
  }
});

describe("the command snapshot (B7)", () => {
  test("a command changed while policy resolution is pending is parsed from its snapshot", async () => {
    installTransaction("commit");
    const command: any = { op: "status", id: "agent-a", status: "deactivated" };
    adminReadHook = async () => {
      command.status = "active";
      command.extra = 1;
    };
    const response = await post(command);
    expect(response.status).toBe(200);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
  });
});

describe("recheck's contract (R4)", () => {
  test("a row whose id is another id keeps the fence", async () => {
    installTransaction("commit");
    markAgentWriteOutcomeUnknown("agent-a");
    recheckRow = () => ({ id: "agent-b", status: "active" });
    const response = await post({ op: "recheck", id: "agent-a" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("agent_lookup_failed");
    expect(agentWriteOutcomeUnknown("agent-a"), "a mismatched row does not clear the fence").toBe(true);
  });

  test("an unreadable row keeps the fence", async () => {
    installTransaction("commit");
    const { markAgentWriteOutcomeUnknown } = await import("../../resources/agent-write-lock.ts");
    markAgentWriteOutcomeUnknown("agent-a");
    recheckRow = () => ({
      id: "agent-a",
      status: "active",
      get updatedAt(): string {
        throw new Error("the stored timestamp is unreadable");
      },
    });
    const response = await post({ op: "recheck", id: "agent-a" });
    expect(response.status).toBe(503);
    expect(agentWriteOutcomeUnknown("agent-a"), "an unreadable row does not clear the fence").toBe(true);
  });
});
