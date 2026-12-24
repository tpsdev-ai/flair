/**
 * staged-write-double.ts — for unit tests that drive an owned transaction
 * against in-memory rows: writes are staged through the transaction's
 * `addWrite`, as Harper's table writes are, and each staged write's `commit`
 * runs with the row stored by then once the callback resolves.
 */

/** A table store over `rows`. A row's version is its `version` in `versions`, else 1. */
export function rowStore(rows: () => Map<string, any>, versions: Map<string, number> = new Map()) {
  return {
    getEntry(id: string) {
      const value = rows().get(id);
      return value ? { value: { ...value }, version: versions.get(id) ?? 1 } : undefined;
    },
  };
}

/** Stage `commit` for row `id` in `ctx`'s transaction. */
export function stageWrite(ctx: any, store: any, id: string, commit: () => void): void {
  ctx.transaction.addWrite({ key: id, store, entry: store.getEntry(id), commit });
}

/** Store `row` as `id` in `rows`: staged while `ctx`'s transaction is open, else at once. */
export function storeRow(ctx: any, store: any, rows: Map<string, any>, id: string, row: any): void {
  const commit = () => { rows.set(id, row); };
  if (ctx?.transaction?.open === 1) stageWrite(ctx, store, id, commit);
  else commit();
}

/** Harper's global `transaction`. `beforeCommit` runs after the callback and
 *  before the first staged write commits. A throw before then drops every
 *  staged write; a throw from a later write's commit does not undo the writes
 *  committed before it. */
export function stagingTransaction(opts: { startedAt?: number; beforeCommit?: () => void } = {}) {
  return async (ctx: any, callback: () => any) => {
    const previous = ctx.transaction;
    const writes: any[] = [];
    const startedAt = opts.startedAt ?? 1;
    const readTxn = { getTimestamp: () => startedAt };
    ctx.transaction = {
      open: 1, writes,
      getReadTxn: () => readTxn,
      addWrite(write: any) { writes.push(write); return write; },
    };
    try {
      const result = await callback();
      opts.beforeCommit?.();
      for (const write of writes) write.commit(startedAt, write.store.getEntry?.(write.key));
      return result;
    } finally {
      if (previous === undefined) delete ctx.transaction;
      else ctx.transaction = previous;
    }
  };
}
