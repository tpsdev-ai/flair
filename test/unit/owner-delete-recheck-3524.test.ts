/**
 * owner-delete-recheck-3524.test.ts — the post-commit row confirmation of
 * deleteOwnedRow (flair#3524).
 *
 * Harper can return `true` from `delete()` and resolve the transaction even
 * when it skips the deletion at commit.
 * The helper therefore reads the stored row in a fresh context after the
 * commit: a row still stored is a 409 `stored_row_changed`, and an unreadable
 * read is an error, never a success.
 *
 * A write that started earlier than the delete's transaction can still commit
 * after the delete is staged. The delete then aborts: the row that write left
 * is a 409, and a row that is gone by then is reported deleted.
 *
 * Driven against a table double; the global transaction is a stand-in that runs
 * the callback with a transaction carrying a read time (request-transaction.ts
 * reaches Harper's `transaction` on the global).
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { rowStore, stageWrite, stagingTransaction } from "../helpers/staged-write-double";
import { deleteOwnedRow, StoredRowConfirmationError } from "../../resources/owner-delete-recheck.ts";

const store = new Map<string, any>();
const readContexts: { hasTransaction: boolean; bare: boolean }[] = [];
let reads = 0;
let throwsOnRead = 0;
let deleteLands = true;
let deleteCalls = 0;
let recreateAfterDelete = false;
/** The version of each row, against the transaction's start time STARTED_AT. */
const versions = new Map<string, number>();
const STARTED_AT = 10;
/** Another write's commit, right after the delete is staged or right before it commits. */
let afterStage: (() => void) | undefined;
let beforeCommit: (() => void) | undefined;

function installTransaction() {
  const saved = (globalThis as any).transaction;
  (globalThis as any).transaction = stagingTransaction({ startedAt: STARTED_AT, beforeCommit: () => beforeCommit?.() });
  return () => {
    (globalThis as any).transaction = saved;
  };
}
const restore = installTransaction();
afterAll(() => restore());

const confirmationFailure = new Error("simulated confirmation read failure");

const table = {
  async get(id: string, context?: unknown) {
    reads++;
    // Recorded at read time: the owned transaction removes its marker when it
    // closes.
    readContexts.push({ hasTransaction: Boolean((context as any)?.transaction), bare: context !== undefined });
    if (throwsOnRead === reads) throw confirmationFailure;
    return store.has(id) ? { ...store.get(id) } : null;
  },
  async delete(id: string, context?: unknown) {
    deleteCalls++;
    stageWrite(context, table.primaryStore, id, () => {
      // Harper can return true from the delete and still skip it at commit.
      if (!deleteLands || (versions.get(id) ?? 1) > STARTED_AT) return;
      store.delete(id);
      if (recreateAfterDelete) store.set(id, { id, ownerId: "agent-a", scope: "recreated" });
    });
    afterStage?.();
    return true;
  },
  primaryStore: rowStore(() => store, versions),
};

const ID = "grant-1";
const spec = {
  table,
  tableName: "MemoryGrant",
  id: ID,
  ownerField: "ownerId",
  callerId: "agent-a",
  point: "grant-delete",
};

beforeEach(() => {
  store.clear();
  store.set(ID, { id: ID, ownerId: "agent-a", scope: "read" });
  readContexts.length = 0;
  reads = 0;
  throwsOnRead = 0;
  deleteLands = true;
  deleteCalls = 0;
  recreateAfterDelete = false;
  versions.clear();
  afterStage = beforeCommit = undefined;
});

describe("deleteOwnedRow — the committed row decides what is reported (flair#3524)", () => {
  it("reports deleted when the committed row is gone", async () => {
    const outcome = await deleteOwnedRow({}, spec);
    expect(outcome.kind).toBe("deleted");
    expect(deleteCalls).toBe(1);
    expect(store.has(ID)).toBe(false);
    // The decision read runs in the transaction; the confirmation and the
    // post-commit read use explicit fresh contexts.
    expect(readContexts).toHaveLength(3);
    expect(readContexts[0].hasTransaction, "the decision read runs in the transaction").toBe(true);
    expect(readContexts[1]).toEqual({ hasTransaction: false, bare: true });
    expect(readContexts[2]).toEqual({ hasTransaction: false, bare: true });
  });

  it("refuses 409 stored_row_changed when the delete left the row stored", async () => {
    deleteLands = false;
    const outcome = await deleteOwnedRow({}, spec);
    expect(outcome.kind).toBe("refused");
    const response = (outcome as any).response as Response;
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("stored_row_changed");
    expect(body.message).toBe("a MemoryGrant row is present after the delete; the deletion could not be confirmed");
    expect(store.has(ID), "the stored row is kept").toBe(true);
  });

  it("a row recreated after deletion leaves the deletion unconfirmed", async () => {
    recreateAfterDelete = true;
    const outcome = await deleteOwnedRow({}, spec);
    expect(outcome.kind).toBe("refused");
    const response = (outcome as any).response as Response;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "stored_row_changed",
      message: "a MemoryGrant row is present after the delete; the deletion could not be confirmed",
    });
    expect(store.get(ID).scope).toBe("recreated");
  });

  it("an unreadable post-commit confirmation is an error, never a success", async () => {
    throwsOnRead = 3;
    const error = await deleteOwnedRow({}, spec).catch((err) => err);
    expect(error).toBeInstanceOf(StoredRowConfirmationError);
    expect(error.message).toBe("stored row confirmation read failed");
    expect(error.cause).toBe(confirmationFailure);
  });
});

describe("deleteOwnedRow — another write commits once the delete is staged (flair#3524)", () => {
  const moveTo = (ownerId: string, version: number) => () => {
    store.set(ID, { id: ID, ownerId, scope: "read" });
    versions.set(ID, version);
  };

  for (const [when, install] of [
    ["before the last check", (write: () => void) => { afterStage = write; }],
    ["after the last check", (write: () => void) => { beforeCommit = write; }],
  ] as const) {
    // 1 is the version the row has already: Harper merges into a newer row without changing it.
    for (const [order, version] of [["earlier than the row's last write", 1], ["earlier", STARTED_AT - 1], ["at the same time", STARTED_AT], ["later", STARTED_AT + 1]] as const) {
      it(`a write that started ${order} and commits ${when} keeps its row: 409 stored_row_changed`, async () => {
        install(moveTo("agent-b", version));
        const outcome = await deleteOwnedRow({}, spec);
        expect(outcome.kind).toBe("refused");
        expect(await (outcome as any).response.json()).toMatchObject({ error: "stored_row_changed" });
        expect(store.get(ID)).toEqual({ id: ID, ownerId: "agent-b", scope: "read" });
      });
    }

    it(`a row another write removed ${when} is reported deleted`, async () => {
      install(() => { store.delete(ID); });
      expect(await deleteOwnedRow({}, spec)).toEqual({ kind: "deleted", result: true });
      expect(store.has(ID)).toBe(false);
    });
  }

  it("a delete the table did not stage is an error, never a success", async () => {
    const silent = { ...table, async delete() { return true; } };
    await expect(deleteOwnedRow({}, { ...spec, table: silent })).rejects.toThrow("not exactly one operation");
    expect(store.has(ID)).toBe(true);
  });

  it("a last check that cannot read the row is an error, and nothing is deleted", async () => {
    const unreadable = { ...table, primaryStore: { getEntry() { throw new Error("simulated store read failure"); } } };
    const stagesThere = { ...unreadable, async delete(id: string, context?: unknown) {
      (context as any).transaction.addWrite({ key: id, store: unreadable.primaryStore, commit: () => store.delete(id) });
      return true;
    } };
    await expect(deleteOwnedRow({}, { ...spec, table: stagesThere })).rejects.toThrow("simulated store read failure");
    expect(store.has(ID)).toBe(true);
  });
});
