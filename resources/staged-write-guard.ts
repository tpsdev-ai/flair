import { CommittedRowChanged, sameFullStoredRow } from "./write-back.js";
import type { WriteJournal } from "./write-journal.js";

/**
 * Keep `journal`'s staged write of row `id` off a row its transaction did not
 * read (flair#3524). `basis` is the row the transaction read, null when it
 * found none; `start` is what keepStartTime returned for it.
 *
 * keepStartTime orders this write below a write that started later. A write
 * that started EARLIER can still commit between the read and this commit, and
 * Harper then runs the staged write again on the row it finds. So call this
 * once the write is staged: it reads the committed row again, and it compares
 * the row's version when Harper runs the write again, as the Agent removal does
 * (flair#3543). Either throws {@link CommittedRowChanged} on a row that is not
 * `basis`, which aborts the transaction. A row with a version above `start` is
 * not refused here: the caller's read after the commit decides on that one.
 */
export async function guardStagedWrite(journal: WriteJournal, store: any, id: string, basis: any, start: number): Promise<void> {
  const staged = journal.entries.filter((entry) => entry.operation.store === store && String(entry.operation.key) === id);
  if (staged.length !== 1) throw new Error("write journal: the guarded write is not exactly one operation for its row");
  const committed = await store.getEntry(id, { uncachedRead: true });
  if (!sameFullStoredRow(committed?.value, basis) && !(committed?.version > start)) throw new CommittedRowChanged();
  const operation = staged[0].operation;
  const commit = operation.commit;
  operation.commit = (...args: any[]) => {
    const found = args[1]?.version;
    if (found !== committed?.version && !(found > start)) throw new CommittedRowChanged();
    return commit.apply(operation, args);
  };
}
