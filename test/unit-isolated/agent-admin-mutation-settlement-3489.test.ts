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
 * handler run. Most lock-acquiring cases assert the fence recorded inside
 * `store.unlock()` against the released key's id; the recheck cases read
 * `agentWriteOutcomeUnknown()` after `post()`, and the snapshot and pre-lock
 * validation cases do not assert the fence. `recheck` runs under the lock but
 * not in an owned transaction.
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
let staged: { key?: unknown; duplicate?: boolean; swapped?: boolean; skipped?: boolean; superseded?: boolean; rowChangedDuringUpdate?: boolean } = {};
/** Per-case read faults: the 1-based call numbers, per id, that throw. */
let getFaults = new Map<string, number[]>();
const getCalls = new Map<string, number>();
let updateThrows = false;
/** The version the uncached entry answers. */
let entryVersion: unknown = 1;
/** When set, the uncached entry's value is built from the row through this. */
let entryValueHook: ((row: any) => any) | null = null;
/** The 1-based `getEntry` call numbers, per id, that throw. */
let entryFaults = new Map<string, number[]>();
const entryCalls = new Map<string, number>();
/** Every `getEntry` call in order, with the options it was handed. */
const entryReads: Array<{ id: string; options: any }> = [];
/** Every `table.update` call in order, with the fields it was handed. */
const updateCalls: Array<{ id: string; fields: Record<string, unknown> }> = [];
/** Every `table.delete` call in order. */
const deleteCalls: Array<{ id: string }> = [];
/** Per-case delete result: Harper answers false when it did not stage the delete. */
let deleteResult: unknown = true;
/** Per-case read delay, in ms, for the row under test. */
let readDelayMs = 0;
/** Per-case uncached-entry read delay, in ms. */
let entryDelayMs = 0;
let readThrows = false;
let adminReadHook: (() => Promise<void>) | null = null;
/** Per-case replacement for the row `recheck` reads. */
let recheckRow: (() => any) | null = null;
/** Per-case override of any Agent row read: `undefined` keeps the stored row. */
let getRowHook: ((id: string, call: number) => any) | null = null;
let fenceAtUnlock: boolean | null = null;
/** Per-case release failure: the commit applied, then the lock helper threw. */
let unlockThrows = false;
let idReleaseFault = false;
const events: string[] = [];
let fenceProbe: (id: string) => boolean = () => false;
let lockAttempts = 0;
let gateFault: "acquire" | "reset" | "release" | null = null;
/** Per-case: the Agent roster read throws (the R6 unreadable-roster refusal). */
let rosterThrows = false;
/** Per-case: the Agent table offers no lock at all (the R6 lock-unavailable refusal). */
let locklessStore = false;

const store = {
  getEntry: (id: string, options?: any) => {
    const text = String(id);
    entryReads.push({ id: text, options });
    const call = (entryCalls.get(text) ?? 0) + 1;
    entryCalls.set(text, call);
    if (entryFaults.get(text)?.includes(call)) throw new Error("the entry could not be read");
    const row = rows.get(text);
    const entry = row === undefined ? undefined : { version: entryVersion, value: entryValueHook ? entryValueHook(row) : { ...row } };
    return entryDelayMs > 0 ? new Promise((resolve) => setTimeout(() => resolve(entry), entryDelayMs)) : entry;
  },
  tryLock: (key: unknown) => {
    if (gateFault === "acquire" && Array.isArray(key) && key.length === 1) throw new Error("gate");
    if (Array.isArray(key)) events.push("lock " + key.join("/"));
    lockAttempts += 1;
    return true;
  },
  resetReadTxn() {
    if (gateFault === "reset" && lockAttempts === 1) throw new Error("reset");
  },
  unlock: (key: unknown) => {
    if (Array.isArray(key) && key.length === 1 && gateFault === "release") throw new CommittedRowChanged();
    if (unlockThrows) throw new Error("the lock could not be released");
    const id = Array.isArray(key) ? key[1] : undefined;
    if (Array.isArray(key)) events.push("unlock " + key.join("/"));
    if (id !== undefined) {
      fenceAtUnlock = fenceProbe(String(id));
      if (idReleaseFault) throw new CommittedRowChanged();
    }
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
      return locklessStore ? {} : tableStore;
    },
    async get(id: string) {
      const text = String(id);
      if (readDelayMs > 0 && text === "agent-a") await new Promise((resolve) => setTimeout(resolve, readDelayMs));
      if (readThrows) throw new Error("the Agent table could not be read");
      const call = (getCalls.get(text) ?? 0) + 1;
      getCalls.set(text, call);
      if (text !== "admin-user") events.push("read " + text);
      if (getFaults.get(text)?.includes(call)) throw new Error("the Agent row could not be read");
      if (text === "agent-a" && recheckRow) return recheckRow();
      if (getRowHook) {
        const overridden = getRowHook(text, call);
        if (overridden !== undefined) return overridden;
      }
      if (text === "admin-user" && adminReadHook) {
        const hook = adminReadHook;
        adminReadHook = null;
        await hook();
      }
      return rows.get(text);
    },
    async *search() {
      if (rosterThrows) throw new Error("the Agent roster could not be read");
      for (const row of rows.values()) yield row;
    },
    async create(fields: Record<string, unknown>, ctx: any) {
      const operation: Write = {
        store,
        key: fields.id,
        commit() {
          if (stageApplied) operation.stagedEntry = { value: { ...fields } };
        },
        apply() {
          rows.set(String(fields.id), { ...fields });
        },
      };
      if (typeof ctx?.transaction?.addWrite !== "function") throw new Error("no transaction on the context");
      ctx.transaction.addWrite(operation);
      // A create has no prior row: the journal records `before` as absent.
      operation.commit(1, undefined);
    },
    async update(id: string, fields: Record<string, unknown>, ctx: any) {
      updateCalls.push({ id, fields: { ...fields } });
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
      // A competing change committed between this write and its post-stage basis
      // confirmation.
      if (staged.rowChangedDuringUpdate) rows.set(String(id), { ...rows.get(String(id)), name: "changed" });
      operation.commit(1, operation.entry);
    },
    async delete(id: string, ctx: any) {
      deleteCalls.push({ id });
      const operation: Write = {
        store: staged.swapped ? replacementStore : store,
        key: staged.key ?? id,
        skipped: staged.skipped,
        superseded: staged.superseded,
        entry: { value: { ...rows.get(String(id)) } },
        commit() {
          // A staged removal commits a tombstone entry: the row's key with an
          // absent value, which a skipped delete can still carry.
          if (stageApplied) operation.stagedEntry = { value: undefined };
        },
        apply() {
          rows.delete(String(id));
        },
      };
      if (typeof ctx?.transaction?.addWrite !== "function") throw new Error("no transaction on the context");
      ctx.transaction.addWrite(operation);
      operation.commit(1, operation.entry);
      return deleteResult;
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
const { isKnownNoWrite } = await import("../../src/lib/agent-admin-mutation.ts");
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
    let startTime = 0;
    const txn: any = {
      open: 1,
      saveCommits: false,
      writes,
      // keepStartTime assigns the read handle's start time (R6). The setter is
      // recorded, so a case can assert the delete took its time before staging.
      get timestamp() {
        return startTime;
      },
      set timestamp(value: number) {
        startTime = value;
        events.push("start-time " + value);
      },
      getReadTxn() {
        // The read handle's start time: keepStartTime copies it onto the txn.
        return { getTimestamp: () => 1 };
      },
      addWrite(write: Write) {
        events.push("stage");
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
  entryVersion = 1;
  entryValueHook = null;
  entryFaults = new Map();
  entryCalls.clear();
  entryReads.length = 0;
  updateCalls.length = 0;
  readThrows = false;
  readDelayMs = 0;
  entryDelayMs = 0;
  deleteCalls.length = 0;
  deleteResult = true;
  adminReadHook = null;
  recheckRow = null;
  getRowHook = null;
  fenceAtUnlock = null;
  unlockThrows = false;
  idReleaseFault = false;
  events.length = 0;
  tableStore = store;
  gateFault = null;
  rosterThrows = false;
  locklessStore = false;
  resetAgentWriteOutcomeUnknownForTest("agent-new");
  lockAttempts = 0;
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

  test("a release failure after the committed status write answers 503 agent_write_unavailable with the row written", async () => {
    installTransaction("commit");
    unlockThrows = true;
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("agent_write_unavailable");
    expect(rows.get("agent-a")?.status, "the deactivation is committed").toBe("deactivated");
    expect(fenceAtUnlock, "the release never observed the fence").toBeNull();
    // The CLI's classifier must not call this a proven no-write: the row changed.
    expect(isKnownNoWrite("status", 503, "agent_write_unavailable")).toBe(false);
    expect(isKnownNoWrite("recheck", 503, "agent_write_unavailable")).toBe(false);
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

  test("a settlement rejection with an intact unapplied entry still fences", async () => {
    installTransaction("reject-after-apply", undefined, false);
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status, "the write applied and was not undone").toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("fulfilled settlement with an intact unapplied entry fences", async () => {
    installTransaction("commit", undefined, false);
    const response = await post({
      op: "status", id: "agent-a", status: "deactivated",
    });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    await expectRefusalThenRecheck("agent-a");
  });

  test("a fulfilled transaction whose lost entry fails the coverage check fences", async () => {
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length === 0) throw new Error("the journal did not hold this attempt's entry");
      journal.entries.length = 0;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status, "the write applied and was not undone").toBe("deactivated");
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

  test("a different key and a duplicate entry abort before settlement", async () => {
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

  test("the table's store replaced after settlement fences while the entry's store is unchanged", async () => {
    installTransaction("commit", () => {
      tableStore = replacementStore;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    tableStore = store;
  });

  for (const [command, point, applied] of [
    [{ op: "status", id: "agent-a", status: "deactivated" }, "agent-admin-mutation-settled", { status: "deactivated" }],
    [
      { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: "Q".repeat(43) },
      "agent-admin-mutation-rotation-settled",
      { publicKey: "Q".repeat(43) },
    ],
  ] as const) {
    test(`${command.op}: an operation substituted after the journal's coverage check, retaining its entry, key and store, fences`, async () => {
      const { mkdtempSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "flair-3489-substitute-"));
      process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = "1";
      process.env.FLAIR_TEST_PAUSE_DIR = dir;
      let captured: any = null;
      try {
        installTransaction("commit", () => {
          captured = currentWriteJournal();
          if (!captured || captured.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
        });
        writeFileSync(join(dir, `arm.${point}`), "");
        const pending = post({ ...command });
        const deadline = Date.now() + 10_000;
        while (!existsSync(join(dir, `paused.${point}`)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(existsSync(join(dir, `paused.${point}`)), "the command never paused after settlement").toBe(true);
        const entry = captured.entries[0];
        entry.operation = { store, key: "agent-a", entry: entry.operation.entry };
        writeFileSync(join(dir, `go.${point}`), "");
        const response = await pending;
        await expectFencedUnknown(response);
        expect(rows.get("agent-a")).toMatchObject(applied);
      } finally {
        delete process.env.FLAIR_TEST_PAUSE_DIR;
        delete process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("a write superseded during settlement fences instead of confirming", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.superseded = true;
    });
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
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

describe("the stored row's classification (B17)", () => {
  test("a row with no stored status accepts the status command", async () => {
    installTransaction("commit");
    delete rows.get("agent-a").status;
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    expect(fenceAtUnlock).toBe(false);
  });

  test("a row with an explicitly null status accepts the status command", async () => {
    installTransaction("commit");
    rows.get("agent-a").status = null;
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(rows.get("agent-a")?.status).toBe("deactivated");
    expect(fenceAtUnlock).toBe(false);
  });

  test("a row with an unrecognized status is refused 409 and left unchanged", async () => {
    installTransaction("commit");
    rows.get("agent-a").status = "pending";
    const response = await post({ op: "status", id: "agent-a", status: "deactivated" });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: "stored_row_changed" });
    expect(rows.get("agent-a")?.status, "the row is unchanged").toBe("pending");
    expect(fenceAtUnlock, "a refusal before staging fences nothing").toBe(false);
  });

  test("a promotion whose committed kind changes to surface fences", async () => {
    installTransaction("commit", () => {
      rows.get("agent-a").kind = "surface";
    });
    const response = await post({ op: "promote", id: "agent-a", defaultTrustTier: "endorsed" });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.kind).toBe("surface");
  });

  for (const [label, point, command] of [
    ["before staging", "agent-admin-mutation-after-read", { op: "status", id: "agent-a", status: "deactivated" }],
    ["after a rotation is staged", "agent-admin-mutation-rotation-after-stage", { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: "Q".repeat(43) }],
  ] as const) {
    test(`a hold signal fired ${label} refuses agent_busy and leaves the row as it was`, async () => {
      const { mkdtempSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "flair-3489-signal-"));
      process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = "1";
      process.env.FLAIR_TEST_PAUSE_DIR = dir;
      const controllers: AbortController[] = [];
      const Real = globalThis.AbortController;
      class Capturing extends Real {
        constructor() {
          super();
          controllers.push(this);
        }
      }
      (globalThis as any).AbortController = Capturing;
      try {
        installTransaction("commit");
        const before = structuredClone(rows.get("agent-a"));
        writeFileSync(join(dir, `arm.${point}`), "");
        const pending = post({ ...command });
        const deadline = Date.now() + 10_000;
        while (!existsSync(join(dir, `paused.${point}`)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(existsSync(join(dir, `paused.${point}`)), "the command never reached its pause").toBe(true);
        controllers[0]?.abort();
        writeFileSync(join(dir, `go.${point}`), "");
        const response = await pending;
        expect(response.status).toBe(503);
        expect(response.body).toEqual({ error: "agent_busy" });
        expect(events.filter((event) => event === "stage")).toHaveLength(command.op === "rotateKey" ? 1 : 0);
        expect(rows.get("agent-a"), "the complete row is unchanged").toEqual(before);
        expect(fenceAtUnlock, "an aborted hold fences nothing").toBe(false);
      } finally {
        (globalThis as any).AbortController = Real;
        delete process.env.FLAIR_TEST_PAUSE_DIR;
        delete process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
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

describe("the closed command at receipt (B16)", () => {
  test("a command carrying an own __proto__ key is refused with its row unchanged and no lock taken", async () => {
    installTransaction("commit");
    const command = JSON.parse('{"op":"status","id":"agent-a","status":"deactivated","__proto__":{"extra":1}}');
    expect(Object.prototype.hasOwnProperty.call(command, "__proto__"), "the parsed key is an own key").toBe(true);
    const before = structuredClone(rows);
    const response = await post(command);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_agent_command" });
    expect(rows, "every row is unchanged").toEqual(before);
    expect(lockAttempts, "no lock was acquired").toBe(0);
  });

  test("a command with an ordinary extra key is refused with its row unchanged and no lock taken", async () => {
    installTransaction("commit");
    const before = structuredClone(rows);
    const response = await post({ op: "status", id: "agent-a", status: "deactivated", extra: 1 });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_agent_command" });
    expect(rows, "every row is unchanged").toEqual(before);
    expect(lockAttempts, "no lock was acquired").toBe(0);
  });

  test("an invalid string id is refused with its row unchanged and no lock taken", async () => {
    installTransaction("commit");
    const before = structuredClone(rows);
    const response = await post({ op: "status", id: "a b", status: "deactivated" });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid_agent_id" });
    expect(rows, "every row is unchanged").toEqual(before);
    expect(lockAttempts, "no lock was acquired").toBe(0);
  });
});

describe("recheck's contract (R4)", () => {
  test("a stored numeric id does not match the requested string id and keeps the fence", async () => {
    installTransaction("commit");
    markAgentWriteOutcomeUnknown("7");
    rows.get("7").id = 7;
    const response = await post({ op: "recheck", id: "7" });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: "agent_lookup_failed" });
    expect(agentWriteOutcomeUnknown("7"), "a numeric stored id does not clear the fence").toBe(true);
  });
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

/**
 * R3 — the creation path confirms its journal entry by the pre-stage basis it
 * decided from. Journal faults in afterCommit run after application.
 */
describe("R3 — the creation path's journal evidence (unit-isolated)", () => {
  /** The canonical base64url encoding of 32 zero bytes. */
  const KEY = "A".repeat(43);

  const insert = { op: "insertAgent", id: "agent-new", mode: "ordinary", publicKey: KEY };
  const principal = {
    op: "addPrincipal", id: "agent-new", kind: "human", name: "Agent A", admin: false,
    defaultTrustTier: "unverified", runtime: null, publicKey: KEY,
  };
  const idpPrincipal = {
    op: "insertIdpPrincipal", id: "agent-new", kind: "human", idpProvider: "github", idpSubject: "octocat",
  };
  for (const command of [insert, { ...insert, mode: "bootstrap" }, principal, { ...principal, id: "agent-a" }, idpPrincipal]) {
    test(`existing fence refuses ${command.op} ${"mode" in command ? command.mode : command.id}`, async () => {
      if ("mode" in command && command.mode === "bootstrap") rows.clear();
      installTransaction("commit");
      const before = structuredClone(rows);
      markAgentWriteOutcomeUnknown(command.id);
      expect(await post(command)).toEqual({ status: 503, body: { error: "write_outcome_unknown", remedy: REMEDY } });
      expect(rows).toEqual(before);
      expect(agentWriteOutcomeUnknown(command.id)).toBe(true);
      expect(fenceAtUnlock).toBeNull();
    });
  }

  for (const command of [insert, principal, { ...principal, id: "agent-a" }, idpPrincipal]) {
    test(`${command.op} ${command.id} holds the gate then the id through committed verification`, async () => {
      installTransaction("commit");
      expect((await post(command)).status).toBe(200);
      const read = "read " + command.id;
      const key = "flair-agent-key-register/" + command.id;
      expect(events).toEqual([
        "lock flair-agent-creation", "lock " + key, read, read, "stage", read, read,
        "unlock " + key, "unlock flair-agent-creation",
      ]);
    });

    for (const settlement of ["commit", "reject-after-apply"] as const) {
      test(`${command.op} ${command.id} id release failure after ${settlement} is unconfirmed`, async () => {
        idReleaseFault = true;
        installTransaction(settlement);
        const response = await post(command);
        expect(response).toEqual({ status: 503, body: { error: "agent_write_unavailable" } });
        expect(rows.get(command.id).name).toBe("name" in command ? command.name : command.id);
        expect(fenceAtUnlock).toBe(settlement === "reject-after-apply");
        expect(agentWriteOutcomeUnknown(command.id)).toBe(settlement === "reject-after-apply");
      });
    }
  }

  test("a changed principal basis refuses before staging", async () => {
    installTransaction("commit");
    recheckRow = () => ({ ...rows.get("agent-a"), name: getCalls.get("agent-a") === 1 ? "before" : "after" });
    expect(await post({ ...principal, id: "agent-a" })).toEqual({ status: 409, body: { error: "stored_row_changed" } });
    expect(events).not.toContain("stage");
  });

  test("a late creation rejection fences the applied row", async () => {
    installTransaction("reject-after-apply", undefined, true, () => new CommittedRowChanged());
    await expectCreationUnknown(await post(principal), principal.id);
    expect(rows.get(principal.id).name).toBe(principal.name);
  });

  for (const purpose of ["agentAdd", "addPrincipal"]) {
    test(`preparing ${purpose} leaves a fence in place`, async () => {
      markAgentWriteOutcomeUnknown("agent-a");
      expect((await post({ op: "prepare", for: purpose, id: "agent-a" })).status).toBe(200);
      expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
      expect(lockAttempts).toBe(0);
    });
  }

  for (const fault of ["acquire", "reset", "release"] as const) {
    test(`gate ${fault} exception gives a bounded unconfirmed response`, async () => {
      gateFault = fault;
      installTransaction("commit");
      const response = await post(insert);
      expect(response).toEqual({ status: 503, body: { error: "agent_write_unavailable" } });
      expect(isKnownNoWrite("insertAgent", response.status, response.body.error)).toBe(false);
      expect(rows.has(insert.id)).toBe(fault === "release");
    });
  }

  for (const fault of ["missing", "changed", "unreadable", "preserved key", "updated name", "extra field"] as const) {
    test(`committed read fault fences before id release: ${fault}`, async () => {
      const command = fault === "preserved key" || fault === "updated name" ? { ...principal, id: "agent-a" } : insert;
      installTransaction("commit", () => {
        if (fault === "missing") rows.delete(command.id);
        else if (fault === "unreadable") readThrows = true;
        else if (fault === "updated name") rows.get(command.id).name = "changed";
        else if (fault === "extra field") rows.get(command.id).unexpected = true;
        else rows.get(command.id).publicKey = "changed";
      });
      await expectCreationUnknown(await post(command), command.id);
    });
  }

  test("the IdP principal create stores exactly the row the command names", async () => {
    rows.clear();
    installTransaction("commit");
    const response = await post(idpPrincipal);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ op: "insertIdpPrincipal", effect: "inserted", inserted_hashes: ["agent-new"], skipped_hashes: [] });
    const row = rows.get("agent-new");
    expect(Object.keys(row).sort()).toEqual([
      "admin", "createdAt", "defaultTrustTier", "displayName", "id", "kind", "name", "originatorInstanceId",
      "publicKey", "status", "type", "updatedAt",
    ]);
    expect(row).toMatchObject({
      id: "agent-new", name: "agent-new", displayName: "agent-new", kind: "human", type: "human",
      status: "active", publicKey: "idp:github:octocat", admin: false, defaultTrustTier: "endorsed",
      originatorInstanceId: null,
    });
    expect(row.createdAt).toBe(row.updatedAt);
    expect(Number.isNaN(Date.parse(row.createdAt))).toBe(false);
  });

  test("the IdP principal create works on an empty and on a filled roster", async () => {
    for (const roster of ["empty", "filled"] as const) {
      rows.clear();
      if (roster === "filled") resetRows();
      installTransaction("commit");
      const response = await post(idpPrincipal);
      expect(response.status, roster).toBe(200);
      expect(rows.has("agent-new"), roster).toBe(true);
    }
  });

  test("preparing idpPrincipal reads no roster and no row", async () => {
    const table = (await import("harper")).databases.flair.Agent as any;
    const search = table.search;
    try {
      table.search = () => { throw new Error("the roster must not be read"); };
      expect(await post({ op: "prepare", for: "idpPrincipal", id: "agent-new" })).toEqual({
        status: 200,
        body: { op: "prepare", for: "idpPrincipal", id: "agent-new", protocol: 1, mode: null, version: null },
      });
      expect(lockAttempts).toBe(0);
      expect(getCalls.has("agent-new")).toBe(false);
    } finally {
      table.search = search;
    }
  });

  test("an existing row answers 409 agent_already_exists and stays unchanged", async () => {
    installTransaction("commit");
    const before = structuredClone(rows.get("agent-a"));
    expect(await post({ ...idpPrincipal, id: "agent-a" })).toEqual({ status: 409, body: { error: "agent_already_exists" } });
    expect(rows.get("agent-a")).toEqual(before);
    expect(events).not.toContain("stage");
  });

  test("an extra key, a missing key, a bad kind or a refused identity writes nothing and takes no lock", async () => {
    const { idpProvider: _omitted, ...missingKey } = idpPrincipal;
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ ...idpPrincipal, publicKey: KEY }, "invalid_agent_command"],
      [{ ...idpPrincipal, admin: false }, "invalid_agent_command"],
      [{ ...idpPrincipal, role: "agent" }, "invalid_agent_command"],
      [missingKey, "invalid_agent_command"],
      [{ ...idpPrincipal, kind: 7 }, "invalid_agent_command"],
      [{ ...idpPrincipal, kind: "surface" }, "invalid_agent_command"],
      [{ ...idpPrincipal, idpProvider: 7 }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "a".repeat(65) }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "git:hub" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "git hub" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "git\u0001hub" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpProvider: "mcp-oauth" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: 7 }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: "" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: "a".repeat(256) }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: " octocat" }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: "octocat " }, "invalid_idp_identity"],
      [{ ...idpPrincipal, idpSubject: "oct\u0001cat" }, "invalid_idp_identity"],
    ];
    for (const [command, code] of refused) {
      expect(await post(command), JSON.stringify(command)).toEqual({ status: 400, body: { error: code } });
    }
    expect(lockAttempts).toBe(0);
    expect(rows.has("agent-new")).toBe(false);
  });

  test("a row that appears after the basis read refuses the IdP create with stored_row_changed", async () => {
    rows.delete("agent-new");
    installTransaction("commit");
    getRowHook = (id, call) => (id === "agent-new" && call > 1 ? { id: "agent-new", kind: "human" } : undefined);
    expect(await post(idpPrincipal)).toEqual({ status: 409, body: { error: "stored_row_changed" } });
    expect(rows.has("agent-new")).toBe(false);
    expect(events).not.toContain("stage");
  });

  test("a caller without a credential and a non-administrator are refused the IdP create", async () => {
    const run = async (authorization: string, user: any) => {
      const resource: any = new AgentAdminMutation();
      resource.getContext = () => ({
        request: { headers: { get: (name: string) => (name.toLowerCase() === "authorization" ? authorization : "") } },
        user,
      });
      const res: Response = await resource.post(idpPrincipal);
      return { status: res.status, body: JSON.parse(await res.text()) };
    };
    expect(await run("", { username: "admin-user", role: { permission: { super_user: true } } })).toEqual({
      status: 401,
      body: { error: "authentication required" },
    });
    expect(await run("Basic YWRtaW46c2VjcmV0", { username: "bob", role: { permission: {} } })).toEqual({
      status: 403,
      body: { error: "forbidden" },
    });
    expect(lockAttempts).toBe(0);
    expect(rows.has("agent-new")).toBe(false);
  });

  test("a store without a lock answers agent_lock_unavailable and writes no row", async () => {
    tableStore = {};
    installTransaction("commit");
    expect(await post(idpPrincipal)).toEqual({ status: 503, body: { error: "agent_lock_unavailable" } });
    expect(rows.has("agent-new")).toBe(false);
  });

  test("ordinary execution refuses an empty roster without retry", async () => {
    rows.clear();
    installTransaction("commit");
    expect(await post(insert)).toEqual({ status: 409, body: { error: "stored_row_changed" } });
    expect(rows.size).toBe(0);
  });

  test("missing, malformed and interrupted roster searches refuse preparation and insertion", async () => {
    const table = (await import("harper")).databases.flair.Agent as any;
    const search = table.search;
    try {
      for (const broken of [undefined, () => "", () => ({}), () => { throw new Error(); },
        async function* () { yield rows.get("agent-a"); throw new Error(); }]) {
        table.search = broken;
        installTransaction("commit");
        for (const command of [{ op: "prepare", for: "agentAdd", id: insert.id }, { ...insert, mode: "bootstrap" }]) {
          expect(await post(command)).toEqual({ status: 503, body: { error: "principal_roster_unreadable" } });
          expect(rows.has(insert.id)).toBe(false);
        }
      }
    } finally {
      table.search = search;
    }
  });

  async function expectCreationUnknown(response: { status: number; body: any }, id: string): Promise<void> {
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(REMEDY);
    expect(fenceAtUnlock).toBe(true);
    expect(agentWriteOutcomeUnknown(id), "the id is fenced").toBe(true);
  }

  test("a create whose entry reads skipped during settlement answers write_outcome_unknown", async () => {
    resetAgentWriteOutcomeUnknownForTest("agent-new");
    installTransaction("commit", (writes) => {
      for (const write of writes) write.skipped = true;
    });
    const response = await post({ op: "insertAgent", id: "agent-new", mode: "ordinary", publicKey: KEY });
    await expectCreationUnknown(response, "agent-new");
    expect(rows.get("agent-new")?.id, "the write applied and was not undone").toBe("agent-new");
  });

  test("a write-back whose entry reads superseded during settlement answers write_outcome_unknown", async () => {
    resetAgentWriteOutcomeUnknownForTest("agent-a");
    installTransaction("commit", (writes) => {
      for (const write of writes) write.superseded = true;
    });
    const response = await post({
      op: "addPrincipal", id: "agent-a", kind: "human", name: "Agent A", admin: false,
      defaultTrustTier: "unverified", runtime: null, publicKey: KEY,
    });
    await expectCreationUnknown(response, "agent-a");
    expect(rows.get("agent-a")?.name, "the write-back applied and was not undone").toBe("Agent A");
  });

  test("a write-back whose entry carries a different before than the basis answers write_outcome_unknown", async () => {
    resetAgentWriteOutcomeUnknownForTest("agent-a");
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
      journal.entries[0].before = { ...journal.entries[0].before, status: "deactivated" };
    });
    const response = await post({
      op: "addPrincipal", id: "agent-a", kind: "human", name: "Agent A", admin: false,
      defaultTrustTier: "unverified", runtime: null, publicKey: KEY,
    });
    await expectCreationUnknown(response, "agent-a");
    expect(rows.get("agent-a")?.name).toBe("Agent A");
  });
});

/**
 * R3 — the rotation path confirms its journal entry by the pre-stage basis it
 * decided from, and a release failure after the commit answers unknown.
 */
describe("R3 — the rotation path's journal evidence (unit-isolated)", () => {
  /** The canonical base64url encoding of 32 zero bytes. */
  const OLD_KEY = "A".repeat(43);
  const NEW_KEY = "Q".repeat(43);
  const rotate = { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: NEW_KEY };

  test("an applied rotation whose entry reads skipped during settlement answers write_outcome_unknown", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.skipped = true;
    });
    const response = await post({ ...rotate });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.publicKey, "the write applied and was not undone").toBe(NEW_KEY);
  });

  test("an applied rotation whose entry reads superseded during settlement answers write_outcome_unknown", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.superseded = true;
    });
    const response = await post({ ...rotate });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.publicKey, "the write applied and was not undone").toBe(NEW_KEY);
  });

  test("a rotation whose entry carries a different before than the basis answers write_outcome_unknown", async () => {
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
      journal.entries[0].before = { ...journal.entries[0].before, publicKey: OLD_KEY };
    });
    const response = await post({ ...rotate });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a")?.publicKey).toBe(NEW_KEY);
  });

  test("a rotation whose row changes before the post-stage confirmation answers 409 and commits nothing", async () => {
    installTransaction("commit");
    staged = { rowChangedDuringUpdate: true };
    const response = await post({ ...rotate });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("stored_row_changed");
    expect(rows.get("agent-a")?.publicKey, "the staged key was not applied").toBeUndefined();
    expect(rows.get("agent-a")?.name, "the competing change is preserved").toBe("changed");
    const trace = events.filter((event) => event === "stage" || event.startsWith("read "));
    expect(trace, "basis, pre-stage confirmation, stage, post-stage confirmation").toEqual([
      "read agent-a",
      "read agent-a",
      "stage",
      "read agent-a",
    ]);
  });

  test("the rotation's staged write carries exactly publicKey and updatedAt, once", async () => {
    installTransaction("commit");
    const response = await post({ ...rotate });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(updateCalls.length, "one update").toBe(1);
    expect(updateCalls[0].id).toBe("agent-a");
    expect(Object.keys(updateCalls[0].fields).sort()).toEqual(["publicKey", "updatedAt"]);
    expect(updateCalls[0].fields.publicKey).toBe(NEW_KEY);
  });

  test("a release failure after the committed rotation answers 503 write_outcome_unknown and fences", async () => {
    installTransaction("commit");
    unlockThrows = true;
    const response = await post({ ...rotate });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(REMEDY);
    expect(rows.get("agent-a")?.publicKey, "the rotation is committed").toBe(NEW_KEY);
    expect(agentWriteOutcomeUnknown("agent-a"), "the fence is set before the answer").toBe(true);
  });
});

/** Section 1's rotation preparation: the version it returns and its refusals. */
describe("rotation preparation under the id lock", () => {
  const prepare = { op: "prepare", id: "agent-a", for: "rotateKey" } as const;

  test("prepare answers the uncached version, encoded as a string, and no mode", async () => {
    const response = await post({ ...prepare });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ op: "prepare", for: "rotateKey", id: "agent-a", protocol: 1, mode: null, version: "1" });
  });

  test("prepare refuses an ineligible stored kind with nothing to rotate", async () => {
    for (const [kind, code] of [["surface", "surface_principal_dormant"], ["service", "principal_policy_invalid"]] as const) {
      rows.set("agent-a", { ...rows.get("agent-a"), kind });
      const response = await post({ ...prepare });
      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.error).toBe(code);
    }
  });

  test("prepare answers 404 for an absent row and 503 for an unusable version", async () => {
    const absent = await post({ ...prepare, id: "agent-new" });
    expect(absent.status).toBe(404);
    expect(absent.body.error).toBe("agent_not_found");
    entryVersion = "one";
    const unreadable = await post({ ...prepare });
    expect(unreadable.status).toBe(503);
    expect(unreadable.body.error).toBe("agent_lookup_failed");
  });
});

/** The rotation command's own pre-write refusals: stored kind, absent row, fence. */
describe("rotation refusals (B1, B2)", () => {
  const NEW_KEY = "Q".repeat(43);
  const rotate = { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: NEW_KEY };

  test("rotateKey refuses an ineligible stored kind or an absent id and stages nothing", async () => {
    const cases: Array<[string, any, number, string]> = [
      ["surface", "surface", 403, "surface_principal_dormant"],
      ["service", "service", 403, "principal_policy_invalid"],
      ["null", null, 403, "principal_policy_invalid"],
    ];
    installTransaction("commit");
    for (const [label, kind, status, code] of cases) {
      rows.set("agent-a", { ...rows.get("agent-a"), kind });
      const before = structuredClone(rows.get("agent-a"));
      const response = await post({ ...rotate });
      expect(response.status, `${label}: ${JSON.stringify(response.body)}`).toBe(status);
      expect(response.body.error, label).toBe(code);
      expect(events, `${label}: no stage`).not.toContain("stage");
      expect(rows.get("agent-a"), `${label}: row unchanged`).toEqual(before);
    }
    installTransaction("commit");
    const absent = await post({ ...rotate, id: "agent-new" });
    expect(absent.status).toBe(404);
    expect(absent.body.error).toBe("agent_not_found");
    expect(events).not.toContain("stage");
    expect(rows.has("agent-new")).toBe(false);
  });

  test("prepare(rotateKey) and rotateKey on an already fenced id answer write_outcome_unknown and stage nothing", async () => {
    markAgentWriteOutcomeUnknown("agent-a");
    const prepared = await post({ op: "prepare", id: "agent-a", for: "rotateKey" });
    expect(prepared.status).toBe(503);
    expect(prepared.body.error).toBe("write_outcome_unknown");
    expect(prepared.body.remedy).toBe(REMEDY);
    expect(agentWriteOutcomeUnknown("agent-a"), "the fence is kept").toBe(true);
    expect(events).not.toContain("stage");
    const rotated = await post({ ...rotate });
    expect(rotated.status).toBe(503);
    expect(rotated.body.error).toBe("write_outcome_unknown");
    expect(rotated.body.remedy).toBe(REMEDY);
    expect(agentWriteOutcomeUnknown("agent-a"), "the fence is kept").toBe(true);
    expect(events).not.toContain("stage");
  });
});

/** The uncached entry against the fresh row: a mismatch refuses before staging. */
describe("the entry's agreement with the row (B3, B4)", () => {
  const NEW_KEY = "Q".repeat(43);
  const prepare = { op: "prepare", id: "agent-a", for: "rotateKey" } as const;
  const rotate = { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: NEW_KEY } as const;

  test("a differing entry value refuses prepare 503 agent_lookup_failed and rotateKey 409 stored_row_changed", async () => {
    installTransaction("commit");
    const before = structuredClone(rows.get("agent-a"));
    entryValueHook = (row) => ({ ...row, publicKey: "A".repeat(43) });
    const prepared = await post({ ...prepare });
    expect(prepared.status).toBe(503);
    expect(prepared.body.error).toBe("agent_lookup_failed");
    expect(events).not.toContain("stage");
    const rotated = await post({ ...rotate });
    expect(rotated.status).toBe(409);
    expect(rotated.body.error).toBe("stored_row_changed");
    expect(events).not.toContain("stage");
    expect(rows.get("agent-a"), "the row is unchanged").toEqual(before);
  });

  const failures: Array<[string, () => void, string]> = [
    ["a row read that throws", () => void (getFaults = new Map([["agent-a", [1]]])), "agent_lookup_failed"],
    ["an entry read that throws", () => void (entryFaults = new Map([["agent-a", [1]]])), "agent_lookup_failed"],
    ["a store without a lock", () => void (tableStore = {}), "agent_lock_unavailable"],
    ["a table without a store", () => void (tableStore = undefined), "agent_write_unavailable"],
  ];
  for (const [label, arrange, code] of failures) {
    for (const command of [prepare, rotate]) {
      test(`${label} refuses ${command.op} 503 ${code} and stages nothing`, async () => {
        installTransaction("commit");
        const before = structuredClone(rows.get("agent-a"));
        arrange();
        expect(await post({ ...command })).toEqual({ status: 503, body: { error: code } });
        expect(events).not.toContain("stage");
        expect(rows.get("agent-a")).toEqual(before);
      });
    }
  }

  test("an entry version of NaN or a string refuses prepare 503", async () => {
    for (const version of [NaN, "one"]) {
      entryVersion = version;
      const response = await post({ ...prepare });
      expect(response.status, String(version)).toBe(503);
      expect(response.body.error, String(version)).toBe("agent_lookup_failed");
    }
    expect(events).not.toContain("stage");
  });

  test("a fractional version makes the round trip prepare then rotateKey", async () => {
    installTransaction("commit");
    entryVersion = 1.5;
    const prepared = await post({ ...prepare });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    expect(prepared.body.version).toBe("1.5");
    const rotated = await post({ ...rotate, expectedVersion: prepared.body.version });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rows.get("agent-a")?.publicKey).toBe(NEW_KEY);
  });

  for (const command of [prepare, rotate]) {
    test(`${command.op} reads the entry once, uncached`, async () => {
      installTransaction("commit");
      expect((await post({ ...command })).status).toBe(200);
      expect(entryReads).toEqual([{ id: "agent-a", options: { uncachedRead: true } }]);
    });
  }

  test("a row that changes after the entry read is refused 409 by the confirmation before staging", async () => {
    installTransaction("commit");
    const original = structuredClone(rows.get("agent-a"));
    entryValueHook = (row) => {
      rows.set("agent-a", { ...row, name: "changed" });
      return { ...row };
    };
    expect(await post({ ...rotate })).toEqual({ status: 409, body: { error: "stored_row_changed" } });
    const trace = events.filter((event) => event === "stage" || event.startsWith("read "));
    expect(trace, "the basis read and the confirmation, no stage").toEqual(["read agent-a", "read agent-a"]);
    expect(rows.get("agent-a"), "the competing change is preserved").toEqual({ ...original, name: "changed" });
  });
});

/**
 * B7/B8 — after the rotation has staged its write, a settlement or committed-row
 * failure answers write_outcome_unknown with the fence set before unlock.
 */
describe("a rotation's settlement or committed-read failure fences (B7, B8)", () => {
  const OLD_KEY = "A".repeat(43);
  const rotate = { op: "rotateKey", id: "agent-a", expectedVersion: "1", publicKey: "Q".repeat(43) } as const;
  const journal = () => {
    const current = currentWriteJournal();
    if (!current) throw new Error("no journal under the handler");
    return current;
  };
  const cases: Array<[string, Settlement, ((writes: Write[]) => void) | undefined]> = [
    ["a settlement rejection after the apply", "reject-after-apply", undefined],
    ["a missing journal entry", "commit", () => void (journal().entries.length = 0)],
    ["a replaced journal entry", "commit", () => void (journal().entries[0] = { ...journal().entries[0] })],
    ["a replaced operation", "commit", () => void (journal().entries[0].operation = { ...journal().entries[0].operation })],
    ["an absent committed row", "commit", () => void rows.delete("agent-a")],
    ["an unreadable committed row", "commit", () => void (readThrows = true)],
    ["a committed row of another id", "commit", () => void rows.set("agent-a", { ...rows.get("agent-a"), id: "agent-b" })],
    ["a committed row with another publicKey", "commit", () => void rows.set("agent-a", { ...rows.get("agent-a"), publicKey: OLD_KEY })],
    [
      "a committed row with another updatedAt",
      "commit",
      () => void rows.set("agent-a", { ...rows.get("agent-a"), updatedAt: "1999-01-01T00:00:00.000Z" }),
    ],
  ];

  for (const [label, mode, hook] of cases) {
    test(`${label} answers write_outcome_unknown with the fence set before unlock`, async () => {
      installTransaction(mode, hook);
      const response = await post({ ...rotate });
      await expectFencedUnknown(response);
    });
  }

  test("a settlement rejection after the apply together with a release failure still answers write_outcome_unknown", async () => {
    installTransaction("reject-after-apply");
    unlockThrows = true;
    const response = await post({ ...rotate });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(REMEDY);
    expect(agentWriteOutcomeUnknown("agent-a"), "the fence survives the release failure").toBe(true);
  });
});

/**
 * R6 — removal: one staged delete that takes the read's start time, and a
 * `deleted` answer only from both the settled entry and an absent read-back.
 */
describe("R6 — the removal path (unit-isolated)", () => {
  const remove = { op: "remove", id: "agent-a", expectedVersion: "1" } as const;

  test("a removal stages exactly one delete and answers deleted with no stored row", async () => {
    installTransaction("commit");
    const response = await post({ ...remove });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({
      op: "remove",
      effect: "deleted",
      deleted_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: null,
    });
    expect(deleteCalls).toEqual([{ id: "agent-a" }]);
    expect(rows.has("agent-a"), "the row is gone").toBe(false);
    expect(fenceAtUnlock, "a confirmed removal fences nothing").toBe(false);
  });

  test("the delete takes the read's start time before anything is staged", async () => {
    installTransaction("commit");
    expect((await post({ ...remove })).status).toBe(200);
    const trace = events.filter((event) => event === "stage" || event.startsWith("start-time"));
    expect(trace, "the start time is kept once, before the stage").toEqual(["start-time 1", "stage"]);
  });

  test("a skipped tombstone with an absent read is not a deletion", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.skipped = true;
    });
    const response = await post({ ...remove });
    await expectFencedUnknown(response);
    expect(rows.has("agent-a"), "the fake applied the dropped delete").toBe(false);
  });

  test("a superseded removal is not a deletion", async () => {
    installTransaction("commit", (writes) => {
      for (const write of writes) write.superseded = true;
    });
    const response = await post({ ...remove });
    await expectFencedUnknown(response);
  });

  test("a removal whose entry carries a different before than the basis is not a deletion", async () => {
    installTransaction("commit", () => {
      const journal = currentWriteJournal();
      if (!journal || journal.entries.length !== 1) throw new Error("the journal did not hold this attempt's entry");
      journal.entries[0].before = { id: "agent-a", kind: "agent", status: "active", updatedAt: "2000-01-01T00:00:00.000Z", name: "changed" };
    });
    const response = await post({ ...remove });
    await expectFencedUnknown(response);
    expect(rows.has("agent-a")).toBe(false);
  });

  test("an applied removal whose read-back finds a row is not a deletion", async () => {
    installTransaction("commit", () => {
      rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", name: "created again" });
    });
    const response = await post({ ...remove });
    await expectFencedUnknown(response);
    expect(rows.get("agent-a").name).toBe("created again");
  });

  test("a fenced id is prepared and removed for removal only, and the fence stays", async () => {
    installTransaction("commit");
    markAgentWriteOutcomeUnknown("agent-a");
    const prepared = await post({ op: "prepare", id: "agent-a", for: "remove" });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    expect(agentWriteOutcomeUnknown("agent-a"), "the preparation does not clear the fence").toBe(true);
    const rotation = await post({ op: "prepare", id: "agent-a", for: "rotateKey" });
    expect(rotation.status).toBe(503);
    expect(rotation.body.error).toBe("write_outcome_unknown");
    const response = await post({ op: "remove", id: "agent-a", expectedVersion: prepared.body.version });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(rows.has("agent-a")).toBe(false);
    expect(agentWriteOutcomeUnknown("agent-a"), "the removal does not clear the fence").toBe(true);
  });

  test("a delete that answers false refuses with no fence and leaves the row", async () => {
    installTransaction("commit");
    deleteResult = false;
    const response = await post({ ...remove });
    expect(response.status, JSON.stringify(response.body)).toBe(503);
    expect(response.body).toEqual({ error: "agent_write_unavailable" });
    expect(fenceAtUnlock, "nothing was staged").toBe(false);
    expect(rows.has("agent-a"), "the row is still stored").toBe(true);
  });

  test("a release failure after the committed removal answers write_outcome_unknown", async () => {
    installTransaction("commit");
    unlockThrows = true;
    const response = await post({ ...remove });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(REMEDY);
    expect(rows.has("agent-a"), "the removal is committed").toBe(false);
    expect(agentWriteOutcomeUnknown("agent-a"), "the fence is set before the answer").toBe(true);
  });
});

/** The version binding: another expected version refuses before any table write. */
describe("the version binding refuses another version with no table write", () => {
  test("remove", async () => {
    installTransaction("commit");
    const before = structuredClone(rows.get("agent-a"));
    expect(await post({ op: "remove", id: "agent-a", expectedVersion: "2" })).toEqual({
      status: 409,
      body: { error: "stored_row_changed" },
    });
    expect(deleteCalls, "no delete").toHaveLength(0);
    expect(updateCalls, "no update").toHaveLength(0);
    expect(events).not.toContain("stage");
    expect(rows.get("agent-a")).toEqual(before);
  });

  test("rotateKey", async () => {
    installTransaction("commit");
    const before = structuredClone(rows.get("agent-a"));
    expect(
      await post({ op: "rotateKey", id: "agent-a", expectedVersion: "2", publicKey: "Q".repeat(43) }),
    ).toEqual({ status: 409, body: { error: "stored_row_changed" } });
    expect(updateCalls, "no update").toHaveLength(0);
    expect(deleteCalls, "no delete").toHaveLength(0);
    expect(events).not.toContain("stage");
    expect(rows.get("agent-a")).toEqual(before);
  });
});

/** R7 — literal legacy ids stay removable, on `remove` and its preparation only. */
describe("R7 — the removal-only id exception (unit-isolated)", () => {
  test("prepare for remove applies no stored-kind rule", async () => {
    rows.set("agent-a", { ...rows.get("agent-a"), kind: "surface" });
    const response = await post({ op: "prepare", id: "agent-a", for: "remove" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ op: "prepare", for: "remove", id: "agent-a", protocol: 1, mode: null, version: "1" });
  });

  test("remove applies no stored-kind or status rule", async () => {
    installTransaction("commit");
    rows.set("agent-a", { ...rows.get("agent-a"), kind: "surface", status: "deactivated" });
    const response = await post({ op: "remove", id: "agent-a", expectedVersion: "1" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.deleted_hashes).toEqual(["agent-a"]);
    expect(rows.has("agent-a")).toBe(false);
  });

  test("prepare for remove answers 404 for an absent row", async () => {
    expect(await post({ op: "prepare", id: "agent-new", for: "remove" })).toEqual({
      status: 404,
      body: { error: "agent_not_found" },
    });
  });

  test("remove and prepare for remove accept an id outside the rule", async () => {
    rows.set("owner*", { id: "owner*", kind: "agent", status: "active" });
    installTransaction("commit");
    const prepared = await post({ op: "prepare", id: "owner*", for: "remove" });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    expect(prepared.body.version).toBe("1");
    const response = await post({ op: "remove", id: "owner*", expectedVersion: "1" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.deleted_hashes).toEqual(["owner*"]);
    expect(rows.has("owner*")).toBe(false);
  });

  test("the exception is not widened to rotation", async () => {
    rows.set("owner*", { id: "owner*", kind: "agent", status: "active" });
    installTransaction("commit");
    expect(await post({ op: "prepare", id: "owner*", for: "rotateKey" })).toEqual({
      status: 400,
      body: { error: "invalid_agent_id" },
    });
    expect(
      await post({ op: "rotateKey", id: "owner*", expectedVersion: "1", publicKey: "Q".repeat(43) }),
    ).toEqual({ status: 400, body: { error: "invalid_agent_id" } });
    expect(events).not.toContain("stage");
  });

  test("a removal id must be an exact nonempty string", async () => {
    installTransaction("commit");
    expect(await post({ op: "remove", expectedVersion: "1" })).toEqual({
      status: 400,
      body: { error: "invalid_agent_id" },
    });
    expect(await post({ op: "remove", id: "", expectedVersion: "1" })).toEqual({
      status: 400,
      body: { error: "invalid_agent_id" },
    });
    expect(await post({ op: "remove", id: 7, expectedVersion: "1" })).toEqual({
      status: 400,
      body: { error: "invalid_agent_id" },
    });
    expect(deleteCalls, "nothing was deleted").toHaveLength(0);
  });
});

/** The preparation checks the hold signal after each read (review of #3537). */
describe("preparation checks the hold signal after each read", () => {
  for (const purpose of ["rotateKey", "remove"] as const) {
    test(`a first read that settles past the hold limit refuses prepare(${purpose}) and starts no second read`, async () => {
      installTransaction("commit");
      readDelayMs = 1600;
      const response = await post({ op: "prepare", id: "agent-a", for: purpose });
      expect(response.status, JSON.stringify(response.body)).toBe(503);
      expect(response.body).toEqual({ error: "agent_busy" });
      expect(entryReads, "no second read starts").toHaveLength(0);
      expect(updateCalls).toHaveLength(0);
      expect(deleteCalls).toHaveLength(0);
    }, 15_000);

    test(`a second read that settles past the hold limit refuses prepare(${purpose})`, async () => {
      installTransaction("commit");
      entryDelayMs = 1600;
      const response = await post({ op: "prepare", id: "agent-a", for: purpose });
      expect(response.status, JSON.stringify(response.body)).toBe(503);
      expect(response.body).toEqual({ error: "agent_busy" });
      expect(entryReads).toHaveLength(1);
    }, 15_000);
  }
});

/** 2c-i — the machine-client create, its version and its pre-staging refusals. */
describe("2c-i — the machine-client create (unit-isolated)", () => {
  const KEY = "A".repeat(43);
  const grant = { op: "insertAgent", id: "mcp-a", mode: "mcpClient", publicKey: KEY };

  test("prepare mcpGrant answers the machine-client mode without reading the roster", async () => {
    rosterThrows = true;
    expect(await post({ op: "prepare", id: "mcp-a", for: "mcpGrant" })).toEqual({
      status: 200,
      body: { op: "prepare", for: "mcpGrant", id: "mcp-a", protocol: 1, mode: "mcpClient", version: null },
    });
  });

  test("an mcpClient create writes the seed row with the server-set headless runtime", async () => {
    installTransaction("commit");
    const response = await post(grant);
    expect(response.status).toBe(200);
    expect(response.body.effect).toBe("inserted");
    expect(response.body.version).toBe("1");
    const row = rows.get("mcp-a");
    expect(row.runtime).toBe("headless");
    expect(Object.hasOwn(row, "role")).toBe(false);
    expect(Object.keys(row).sort()).toEqual([
      "admin", "createdAt", "defaultTrustTier", "displayName", "id", "kind", "name",
      "originatorInstanceId", "publicKey", "runtime", "status", "type", "updatedAt",
    ].sort());
    expect(row.publicKey).toBe(KEY);
  });

  test("an mcpClient create applies no roster rule to an empty or a filled roster", async () => {
    installTransaction("commit");
    rows.clear();
    expect((await post(grant)).status).toBe(200);
    installTransaction("commit");
    expect((await post({ ...grant, id: "mcp-b" })).status).toBe(200);
  });

  test("a version whose entry read is not the committed row is null, and the insert still confirms", async () => {
    installTransaction("commit");
    entryValueHook = (row: any) => (row.id === "mcp-a" ? { ...row, publicKey: "B".repeat(43) } : row);
    const response = await post(grant);
    expect(response.body.effect).toBe("inserted");
    expect(response.body.version).toBeNull();
  });

  test("a version whose entry read fails is null, and the insert still confirms", async () => {
    installTransaction("commit");
    entryValueHook = (row: any) => {
      if (row.id === "mcp-a") throw new Error("the entry could not be read");
      return row;
    };
    const response = await post(grant);
    expect(response.status).toBe(200);
    expect(response.body.effect).toBe("inserted");
    expect(response.body.version).toBeNull();
    expect(agentWriteOutcomeUnknown("mcp-a")).toBe(false);
  });

  test("an ordinary create stores no runtime field", async () => {
    installTransaction("commit");
    expect((await post({ ...grant, id: "ordinary-a", mode: "ordinary" })).status).toBe(200);
    expect(Object.hasOwn(rows.get("ordinary-a"), "runtime")).toBe(false);
  });

  test("an unknown create mode refuses 400 and writes nothing", async () => {
    installTransaction("commit");
    for (const mode of ["headless", "", null]) {
      expect(await post({ ...grant, mode })).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
    }
    expect(rows.has("mcp-a")).toBe(false);
    expect(events).not.toContain("stage");
  });

  test("addPrincipal applies no roster rule to an empty roster", async () => {
    rows.clear();
    installTransaction("commit");
    const response = await post({
      op: "addPrincipal", id: "principal-a", kind: "human", name: "Principal A", admin: false,
      defaultTrustTier: "unverified", runtime: null, publicKey: KEY,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.effect).toBe("inserted");
  });

  test("an existing id refuses 409 and leaves the stored row unchanged", async () => {
    const before = { id: "mcp-a", kind: "agent", status: "active", publicKey: KEY };
    rows.set("mcp-a", { ...before });
    installTransaction("commit");
    expect(await post(grant)).toEqual({ status: 409, body: { error: "agent_already_exists" } });
    expect(rows.get("mcp-a")).toEqual(before);
    expect(events).not.toContain("stage");
  });

  test("a store with no lock answers agent_lock_unavailable before any write", async () => {
    locklessStore = true;
    installTransaction("commit");
    const response = await post(grant);
    expect(response).toEqual({ status: 503, body: { error: "agent_lock_unavailable" } });
    expect(isKnownNoWrite("insertAgent", response.status, response.body.error)).toBe(true);
    expect(rows.has("mcp-a")).toBe(false);
    expect(events).not.toContain("stage");
  });

  test("an unreadable roster answers principal_roster_unreadable before any write", async () => {
    rosterThrows = true;
    installTransaction("commit");
    const response = await post({ ...grant, mode: "ordinary" });
    expect(response).toEqual({ status: 503, body: { error: "principal_roster_unreadable" } });
    expect(isKnownNoWrite("insertAgent", response.status, response.body.error)).toBe(true);
    expect(rows.has("mcp-a")).toBe(false);
    expect(events).not.toContain("stage");
  });
});

/** 2c-i R2: the removal's optional expected key, compared under the lock. */
describe("2c-i — the removal's expected key", () => {
  const KEY = "A".repeat(43);
  const OTHER = "B".repeat(43);

  test("a matching expected key deletes the row", async () => {
    rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", publicKey: KEY, updatedAt: "2000-01-01T00:00:00.000Z" });
    installTransaction("commit");
    expect(await post({ op: "remove", id: "agent-a", expectedVersion: "1", expectedPublicKey: KEY })).toEqual({
      status: 200,
      body: { op: "remove", effect: "deleted", deleted_hashes: ["agent-a"], skipped_hashes: [], stored: null },
    });
    expect(rows.has("agent-a")).toBe(false);
  });

  test("a different expected key refuses 409 stored_row_changed and deletes nothing", async () => {
    rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", publicKey: KEY, updatedAt: "2000-01-01T00:00:00.000Z" });
    installTransaction("commit");
    expect(await post({ op: "remove", id: "agent-a", expectedVersion: "1", expectedPublicKey: OTHER })).toEqual({
      status: 409,
      body: { error: "stored_row_changed" },
    });
    expect(rows.get("agent-a").publicKey).toBe(KEY);
    expect(deleteCalls).toEqual([]);
  });

  test("a removal without an expected key deletes a row that has a key", async () => {
    rows.set("agent-a", { id: "agent-a", kind: "agent", status: "active", publicKey: KEY, updatedAt: "2000-01-01T00:00:00.000Z" });
    installTransaction("commit");
    expect((await post({ op: "remove", id: "agent-a", expectedVersion: "1" })).status).toBe(200);
    expect(rows.has("agent-a")).toBe(false);
  });

  test("an expected key that is not a nonempty string, or that is sent with another command, refuses 400", async () => {
    const row = { id: "agent-a", kind: "agent", status: "active", publicKey: KEY, updatedAt: "2000-01-01T00:00:00.000Z" };
    rows.set("agent-a", { ...row });
    installTransaction("commit");
    for (const command of [
      { op: "remove", expectedVersion: "1", expectedPublicKey: null },
      { op: "remove", expectedVersion: "1", expectedPublicKey: 7 },
      { op: "remove", expectedVersion: "1", expectedPublicKey: "" },
      { op: "rotateKey", expectedVersion: "1", publicKey: OTHER, expectedPublicKey: KEY },
      { op: "status", status: "deactivated", expectedPublicKey: KEY },
    ]) {
      expect(await post({ id: "agent-a", ...command }), JSON.stringify(command)).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
    }
    expect(rows.get("agent-a")).toEqual(row);
    expect(deleteCalls).toEqual([]);
  });
});
