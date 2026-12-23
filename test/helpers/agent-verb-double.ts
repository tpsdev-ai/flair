/**
 * agent-verb-double.ts — the store and owned-transaction shape
 * resources/agent-verb-write.ts requires, for a unit-test stand-in of the Agent
 * table (flair#3489 slice 3).
 *
 * The helper reads the row and its VERSION through `primaryStore.getEntry`,
 * takes `primaryStore`'s per-key lock, and requires exactly one staged Agent
 * operation whose `commit` it guards. A double that only stores rows therefore
 * fails the ordinary PATCH: it has no lock, no entry and no staged commit. This
 * double supplies all three, with the version bumped by each applied write, so
 * the helper's confirmation read sees a new version after a write and the one
 * it read when nothing was applied.
 *
 * `transaction` is installed as `globalThis.transaction` by each suite; it
 * collects the operations staged through `stage()` and applies them when the
 * owned callback settles.
 */
export interface AgentVerbDouble {
  /** The stub's `primaryStore`: per-key lock plus `getEntry` with a version. */
  readonly store: Record<string, any>;
  /** Stage one write of `record` at `id`; the owned transaction applies it. */
  stage(id: string, record: Record<string, any>): Record<string, any>;
  /** `globalThis.transaction` for the suite: joins an open transaction, else owns one. */
  transaction(ctx: any, cb: (txn: any) => any): any;
  /** The stored version of `id`, as the helper compares it (as a string). */
  versionIn(id: string): string;
}

export function agentVerbDouble(rows: Map<string, any>): AgentVerbDouble {
  const versions = new Map<string, number>();
  const held = new Set<string>();
  const store: Record<string, any> = {
    tryLock(key: unknown): boolean {
      const text = JSON.stringify(key);
      if (held.has(text)) return false;
      held.add(text);
      return true;
    },
    unlock(key: unknown): void {
      held.delete(JSON.stringify(key));
    },
    resetReadTxn(): void {},
    getEntry(id: unknown): { key: string; value: any; version: number } | undefined {
      const key = String(id);
      return rows.has(key) ? { key, value: rows.get(key), version: versions.get(key) ?? 1 } : undefined;
    },
  };

  let activeTxn: any = null;

  function stage(id: string, record: Record<string, any>): Record<string, any> {
    const operation: Record<string, any> = {
      key: id,
      store,
      entry: store.getEntry(id),
      // Harper sets `stagedEntry` when it stages a write; the journal records
      // the operation as APPLIED from it, and the helper's sole-entry check
      // requires an applied entry.
      stagedEntry: { value: record },
      commit(_version: unknown, _entry: unknown) {
        rows.set(id, record);
        versions.set(id, (versions.get(id) ?? 1) + 1);
      },
    };
    operation.result = undefined;
    if (activeTxn) activeTxn.addWrite(operation);
    else operation.commit(2, operation.entry);
    return operation;
  }

  function transaction(ctx: any, cb: (txn: any) => any): any {
    const context = ctx && typeof ctx === "object" ? ctx : {};
    if (context.transaction && context.transaction.open === 1) return cb(context.transaction);
    const txn: any = {
      open: 1,
      saveCommits: false,
      writes: [] as any[],
      addWrite(operation: any) {
        txn.writes.push(operation);
        return operation.result;
      },
      getReadTxn() {
        return { getTimestamp: () => 1 };
      },
    };
    context.transaction = txn;
    const prior = activeTxn;
    activeTxn = txn;
    const settle = (value: any) => {
      activeTxn = prior;
      for (const operation of txn.writes) operation.commit(2, operation.entry);
      txn.open = 0;
      return value;
    };
    const fail = (error: unknown) => {
      activeTxn = prior;
      txn.open = 0;
      throw error;
    };
    try {
      const result = cb(txn);
      return result && typeof result.then === "function" ? result.then(settle, fail) : settle(result);
    } catch (error) {
      return fail(error);
    }
  }

  return { store, stage, transaction, versionIn: (id: string) => String(versions.get(id) ?? 1) };
}
