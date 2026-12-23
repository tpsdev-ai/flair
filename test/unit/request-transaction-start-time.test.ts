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

  for (const [name, start] of [
    ["0", 0],
    ["-1", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a string", "1700000000000"],
    ["undefined", undefined],
  ] as const) {
    it(`refuses ${name} by name and leaves the stamp alone`, () => {
      const txn = transaction(start);
      expect(() => keepStartTime({ transaction: txn })).toThrow(StartTimeRefused);
      expect(() => keepStartTime({ transaction: txn })).toThrow("refusing to keep the transaction start time");
      expect(txn.timestamp).toBe(0);
    });
  }

  it("refuses a context whose transaction has no getReadTxn", () => {
    const txn = { open: 1, timestamp: 0, writes: [] };
    expect(() => keepStartTime({ transaction: txn })).toThrow(StartTimeRefused);
    expect(() => keepStartTime({ transaction: txn })).toThrow("no transaction with getReadTxn");
    expect(txn.timestamp).toBe(0);
    expect(() => keepStartTime({})).toThrow(StartTimeRefused);
    expect(() => keepStartTime({})).toThrow("no transaction with getReadTxn");
  });

  it("refuses a second call rather than re-stamping", () => {
    const txn = transaction(1_700_000_000_000);
    const c = { transaction: txn };
    expect(keepStartTime(c)).toBe(1_700_000_000_000);
    expect(() => keepStartTime(c)).toThrow(StartTimeRefused);
    expect(() => keepStartTime(c)).toThrow("already given a start time");
    expect(txn.timestamp).toBe(1_700_000_000_000);
  });

  it("refuses a transaction that already holds a staged write", () => {
    const txn = transaction(1_700_000_000_000, [{ key: "m1" }]);
    expect(() => keepStartTime({ transaction: txn })).toThrow(StartTimeRefused);
    expect(() => keepStartTime({ transaction: txn })).toThrow("already holds a staged write");
    expect(txn.timestamp).toBe(0);
  });

  it("refuses a transaction whose pending writes are not in writes", () => {
    const txn = { open: 1, timestamp: 0, writes: [], getReadTxn: () => ({ getTimestamp: () => 1_700_000_000_000 }), hasPendingWrites: () => true };
    expect(() => keepStartTime({ transaction: txn })).toThrow(StartTimeRefused);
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

  it("refuses by name before a plan that would skip runs", async () => {
    let plans = 0;
    const table = {
      async get() { return { id: "m1", content: "a" }; },
      async put(): Promise<never> { throw new Error("must not write"); },
    };
    await expect(writeBackCommittedRow(table, "m1", (): { skip: true } => { plans++; return { skip: true }; }, { label: "unit" }))
      .rejects.toBeInstanceOf(StartTimeRefused);
    expect(plans, "the plan never ran").toBe(0);
  });

  it("refuses by name before a matches that would filter the row", async () => {
    let matchCalls = 0;
    const table = {
      async get() { return { id: "m1", content: "a" }; },
      async put(): Promise<never> { throw new Error("must not write"); },
    };
    await expect(writeBackCommittedRow(table, "m1", (): { skip: true } => ({ skip: true }), { label: "unit", matches: () => { matchCalls++; return false; } }))
      .rejects.toBeInstanceOf(StartTimeRefused);
    expect(matchCalls, "matches never ran").toBe(0);
  });
});
