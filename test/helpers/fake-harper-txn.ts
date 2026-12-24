/**
 * fake-harper-txn.ts — for isolated unit tests that mock `harper` and drive a
 * write-back path (flair#2354).
 *
 * Harper assigns `transaction` onto the global at load, and the write-back
 * helper (resources/write-back.ts, via request-transaction.ts) reaches it there.
 * A unit test that mocks `harper` with an in-memory table must therefore model
 * it, or the helper refuses (A7: no unwrapped write).
 *
 * This installs a simulation of Harper's transaction: while a transaction
 * callback is running, every `stage()` call is staged, whatever context the
 * write carries (the simulation does not check it); get() still returns the
 * committed store, so a staged write is invisible to the committed re-read;
 * staged writes land on explicit commit or successful callback completion.
 * A test's fake table's put() calls `stage()` and, when it returns
 * true, leaves the commit to this simulation.
 */
export function installFakeHarperTransaction(commit: (id: string, row: any) => void) {
  const saved = (globalThis as { transaction?: unknown }).transaction;
  let staged: Map<string, any> | null = null;
  let current: { txn: any; operations: any[] } | null = null;
  // A read handle's start time, as Harper's transaction exposes it: a positive
  // millisecond timestamp the write-back keeps for its attempt.
  let clock = 1_700_000_000_000;
  (globalThis as { transaction?: unknown }).transaction = async (ctx: any, cb: (txn: any) => any) => {
    const map = new Map<string, any>();
    const operations: any[] = [];
    staged = map;
    const start = clock++;
    const readTxn = { getTimestamp: () => start };
    const txn = {
      open: 1,
      timestamp: 0,
      getReadTxn: () => readTxn,
      /** Accepts a write staged the way Harper's tables do; the rows a test
       *  commits still go through stage(). */
      addWrite: (write: any) => write,
      async commit() {
        // Each operation staged with its store runs on the row stored by then;
        // one that throws drops every row of this transaction.
        for (const operation of operations) operation.commit(start, operation.store.getEntry(operation.key));
        for (const [id, row] of map) await commit(id, row);
        map.clear();
      },
    };
    const shared = ctx ?? {};
    shared.transaction = txn;
    current = { txn, operations };
    try {
      const out = await cb(txn);
      await txn.commit();
      return out;
    } finally {
      txn.open = 0;
      staged = null;
      current = null;
    }
  };
  return {
    /** Stage a write while a transaction callback is running; outside one it
     *  returns false and the caller commits the write itself. With `store` (its
     *  `getEntry` reads the committed row) the write is also staged as one
     *  operation of the transaction, for code that checks the row at the commit. */
    stage(id: string, row: any, store?: any): boolean {
      if (!staged) return false;
      if (store && current) {
        const operation = { key: id, store, entry: store.getEntry(id), commit: () => {} };
        current.txn.addWrite(operation);
        current.operations.push(operation);
      }
      staged.set(id, row);
      return true;
    },
    restore(): void {
      (globalThis as { transaction?: unknown }).transaction = saved;
    },
  };
}
