/**
 * row-create-double.ts — a Harper-shaped pair of tables for unit tests of
 * resources/agent-create.ts (flair#3489 slice 2c-iii). Each table reads and
 * stages creates over a caller's own Map, under a `primaryStore` whose lock is
 * keyed by the JSON of the lock key.
 *
 * `installRowCreateTransaction` replaces the global `transaction` helper
 * resources/request-transaction.ts reads: it opens one transaction context,
 * lets the callback stage operations through `addWrite`, then calls each
 * operation's `commit(2, <the entry stored now, or undefined>)`, which records
 * `stagedEntry = { value: record }`. Rows land only when no commit threw, so a
 * refused commit leaves both tables as they were. The hook runs before each
 * commit: it may store a row, throw, or return the entry the commit is given,
 * such as the one a deleted row leaves (`{ value: null, version }`).
 */

export interface RowCreateStore {
  tryLock(key: unknown): boolean;
  unlock(key: unknown): void;
  rows: Map<string, any>;
}

export interface RowCreateTable {
  primaryStore: RowCreateStore;
  rows: Map<string, any>;
  get(id: string, ctx?: any): Promise<any>;
  create(record: any, ctx?: any): Promise<any>;
}

export function rowCreateTable(rows: Map<string, any>): RowCreateTable {
  const held = new Set<string>();
  const primaryStore: RowCreateStore = {
    rows,
    tryLock: (key) => {
      const text = JSON.stringify(key);
      if (held.has(text)) return false;
      held.add(text);
      return true;
    },
    unlock: (key) => { held.delete(JSON.stringify(key)); },
  };
  const table: RowCreateTable = {
    primaryStore,
    rows,
    async get(id) { return rows.get(String(id)) ?? null; },
    async create(record, ctx) {
      if (rows.has(String(record.id))) throw new Error(`a row already exists under '${record.id}'`);
      const operation: any = {
        store: primaryStore,
        key: String(record.id),
        record,
        entry: { value: undefined },
        commit(_time: number, _stored: any) {
          operation.stagedEntry = { value: record };
        },
      };
      if (typeof ctx?.transaction?.addWrite !== "function") throw new Error("row-create-double: no transaction to stage into");
      ctx.transaction.addWrite(operation);
      return record;
    },
  };
  return table;
}

/** Install the global transaction helper; returns its restore function. */
export function installRowCreateTransaction(beforeCommit?: (record: any, rows: Map<string, any>) => { value: any; version: number } | void): () => void {
  const saved = (globalThis as any).transaction;
  (globalThis as any).transaction = async (ctx: any, fn: () => Promise<any>) => {
    const writes: any[] = [];
    ctx.transaction = {
      open: 1,
      writes,
      addWrite(operation: any) { writes.push(operation); },
    };
    const result = await fn();
    const landed: any[] = [];
    for (const operation of writes) {
      const given = beforeCommit?.(operation.record, operation.store.rows);
      const stored = operation.store.rows.has(operation.key) ? { value: operation.store.rows.get(operation.key) } : undefined;
      operation.commit(2, given ?? stored);
      landed.push(operation);
    }
    for (const operation of landed) operation.store.rows.set(operation.key, operation.stagedEntry.value);
    ctx.transaction = { ...ctx.transaction, open: 0 };
    return result;
  };
  return () => {
    if (saved === undefined) delete (globalThis as any).transaction;
    else (globalThis as any).transaction = saved;
  };
}
