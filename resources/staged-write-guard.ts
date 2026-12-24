import { CommittedRowChanged, sameFullStoredRow } from "./write-back.js";
import type { WriteJournal } from "./write-journal.js";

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
 * `Infinity`, and every changed row is refused here.
 */
export async function guardStagedWrite(journal: WriteJournal, store: any, id: string, basis: any, start: number): Promise<void> {
  const staged = journal.entries.filter((entry) => entry.operation.store === store && String(entry.operation.key) === id);
  if (staged.length !== 1) throw new Error("write journal: the guarded write is not exactly one operation for its row");
  const committed = await store.getEntry(id, { uncachedRead: true });
  if (!sameFullStoredRow(committed?.value, basis) && !(committed?.version > start)) throw new CommittedRowChanged();
  const operation = staged[0].operation;
  const commit = operation.commit;
  operation.commit = (...args: any[]) => {
    const found = args[1];
    const same = found?.version === committed?.version && sameFullStoredRow(found?.value, basis);
    if (!same && !(found?.version > start)) throw new CommittedRowChanged();
    return commit.apply(operation, args);
  };
}
