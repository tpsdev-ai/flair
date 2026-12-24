import { txnPausePoint } from "./txn-pause-point.js";
import { CommittedRowChanged, sameFullStoredRow } from "./write-back.js";
import type { WriteJournal } from "./write-journal.js";

/** The writes staged so far in `c`'s transaction, for a guard in a transaction no WriteJournal has recorded. */
export function stagedWrites(c: any): Pick<WriteJournal, "entries"> {
  const entries: WriteJournal["entries"] = [];
  for (let transaction = c?.transaction; transaction; transaction = transaction.next) {
    for (const operation of transaction.writes ?? []) if (operation) entries.push({ operation, transaction, applied: false });
  }
  return { entries };
}

/**
 * Keep `journal`'s staged write of row `id` off a row its transaction did not
 * read (flair#3524). `basis` is the row the transaction read, null when it
 * found none; `start` is what keepStartTime returned for it, or `Infinity`.
 *
 * keepStartTime orders this write below a write that started later. A write
 * that started EARLIER can still commit between the read and this commit, and
 * Harper then runs the staged write again on the row it finds. So call this
 * once the write is staged: it reads the committed row again, and it compares
 * the row's version and value when Harper runs the write again. The value counts
 * too: Harper merges a write that started earlier into a newer row without
 * changing the row's version. Either check throws {@link CommittedRowChanged} on
 * a row that is not `basis`, which aborts the transaction. A row with a version
 * above `start` is not refused here: the caller's read after the commit decides
 * on that one. A caller whose read does not compare every field passes
 * `Infinity`, and every changed row is refused here. `refusedAtCommit` is called
 * when the check at the commit refuses, for what the caller did before a commit
 * it does not own.
 */
export async function guardStagedWrite(journal: Pick<WriteJournal, "entries">, store: any, id: string, basis: any, start: number, refusedAtCommit?: () => void): Promise<void> {
  const staged = journal.entries.filter((entry) => entry.operation.store === store && String(entry.operation.key) === id);
  // Every one is guarded: for a POST to a row's URL Harper stages a mark without
  // changes before the write, and drops it at the commit.
  if (!staged.length) throw new Error("write journal: no operation is staged for the guarded row");
  const committed = await store.getEntry(id, { uncachedRead: true });
  if (!sameFullStoredRow(committed?.value, basis) && !(committed?.version > start)) throw new CommittedRowChanged(basis);
  for (const { operation } of staged) {
    const commit = operation.commit;
    operation.commit = (...args: any[]) => {
      const found = args[1];
      const same = found?.version === committed?.version && sameFullStoredRow(found?.value, basis);
      if (!same && !(found?.version > start)) {
        refusedAtCommit?.();
        throw new CommittedRowChanged(basis);
      }
      return commit.apply(operation, args);
    };
  }
  // Test-only: holds the write after its last read here and before the commit.
  const guarded = txnPausePoint("staged-write-guarded");
  if (guarded) await guarded;
}
