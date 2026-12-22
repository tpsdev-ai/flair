/**
 * owner-delete-recheck-3524.test.ts — the post-commit row confirmation of
 * deleteOwnedRow (flair#3524).
 *
 * Harper can resolve a delete's commit while dropping the delete because a
 * write to the same row has a later version, and still report it applied.
 * The helper therefore reads the stored row in a fresh context after the
 * commit: a row still stored is a 409 `stored_row_changed`, and an unreadable
 * read is an error, never a success.
 *
 * Driven against a table double; the global transaction is a stand-in that runs
 * the callback with a transaction carrying a read time (request-transaction.ts
 * reaches Harper's `transaction` on the global).
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { deleteOwnedRow, StoredRowConfirmationError } from "../../resources/owner-delete-recheck.ts";

const store = new Map<string, any>();
const readContexts: { hasTransaction: boolean; bare: boolean }[] = [];
let reads = 0;
let throwsOnRead = 0;
let deleteLands = true;
let deleteCalls = 0;
let recreateAfterDelete = false;

function installTransaction() {
  const saved = (globalThis as any).transaction;
  (globalThis as any).transaction = async (ctx: any, cb: () => any) => {
    ctx.transaction = { open: 1, writes: [], getReadTxn: () => ({ getTimestamp: () => 1 }) };
    try {
      return await cb();
    } finally {
      delete ctx.transaction;
    }
  };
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
  async delete(id: string) {
    deleteCalls++;
    // A dropped write is reported as applied; the row is left stored.
    if (!deleteLands) return true;
    store.delete(id);
    if (recreateAfterDelete) store.set(id, { id, ownerId: "agent-a", scope: "recreated" });
    return true;
  },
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
