/**
 * request-transaction-start-time.test.ts — keepStartTime (flair#3491).
 *
 * The start time an owned write-back keeps, the named refusal for a time Harper
 * would ignore or has no room for, and that a refusal stages nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { StartTimeRefused, keepStartTime } from "../../resources/request-transaction";
import { writeBackCommittedRow } from "../../resources/write-back";

function transaction(start: unknown, writes: unknown[] = []) {
  return { open: 1, timestamp: 0, writes, getReadTxn: () => ({ getTimestamp: () => start }) };
}

describe("keepStartTime", () => {
  it("keeps the read handle's timestamp as the transaction's start time", () => {
    const txn = transaction(1_700_000_000_000);
    expect(keepStartTime({ transaction: txn })).toBe(1_700_000_000_000);
    expect(txn.timestamp).toBe(1_700_000_000_000);
  });

  it("names its refusal", () => {
    expect(new StartTimeRefused("why").name).toBe("StartTimeRefused");
  });

  for (const [name, start] of [["0", 0], ["NaN", Number.NaN], ["a string", "1700000000000"], ["undefined", undefined]] as const) {
    it(`refuses ${name} by name and leaves the stamp alone`, () => {
      const txn = transaction(start);
      expect(() => keepStartTime({ transaction: txn })).toThrow(StartTimeRefused);
      expect(() => keepStartTime({ transaction: txn })).toThrow("refusing to keep the transaction start time");
      expect(txn.timestamp).toBe(0);
    });
  }

  it("refuses a context whose transaction has no getReadTxn", () => {
    expect(() => keepStartTime({ transaction: { open: 1, timestamp: 0, writes: [] } })).toThrow("no transaction with getReadTxn");
    expect(() => keepStartTime({})).toThrow(StartTimeRefused);
  });

  it("refuses a second call rather than re-stamping", () => {
    const c = { transaction: transaction(1_700_000_000_000) };
    expect(keepStartTime(c)).toBe(1_700_000_000_000);
    expect(() => keepStartTime(c)).toThrow("already given a start time");
  });

  it("refuses a transaction that already holds a staged write", () => {
    const txn = transaction(1_700_000_000_000, [{ key: "m1" }]);
    expect(() => keepStartTime({ transaction: txn })).toThrow("already holds a staged write");
    expect(txn.timestamp).toBe(0);
  });
});

describe("writeBackCommittedRow with an unusable start time", () => {
  let savedTransaction: unknown;
  beforeAll(() => {
    savedTransaction = (globalThis as { transaction?: unknown }).transaction;
    (globalThis as { transaction?: unknown }).transaction = async (ctx: any, cb: (txn: any) => unknown) => {
      const shared = ctx ?? {};
      shared.transaction = { open: 1, timestamp: 0, writes: [], getReadTxn: () => ({ getTimestamp: () => 0 }) };
      try {
        return await cb(shared.transaction);
      } finally {
        shared.transaction.open = 0;
      }
    };
  });
  afterAll(() => {
    (globalThis as { transaction?: unknown }).transaction = savedTransaction;
  });

  it("refuses by name before staging anything", async () => {
    const store = new Map<string, any>([["m1", { id: "m1", content: "a" }]]);
    let puts = 0;
    const table = {
      async get(id: string) { return store.get(id) ?? null; },
      async put(row: any) { puts++; store.set(row.id, { ...row }); return row; },
    };
    await expect(writeBackCommittedRow(table, "m1", (row: any) => ({ idempotent: true, write: { ...row, content: "b" } }), { label: "unit" }))
      .rejects.toBeInstanceOf(StartTimeRefused);
    expect(puts).toBe(0);
    expect(store.get("m1")).toEqual({ id: "m1", content: "a" });
  });
});
