import { Resource, databases } from "harper";

/** Test-only: report what a row is stored as — the version Harper compares
 *  when it decides whether a staged write lands, and the value stored at that
 *  version — plant a row at an explicit version, or remove one at such a
 *  version. The read is uncached and comes after the transaction, so a caller
 *  asserts what Harper holds, not what the write asked for. */
export class WriteBackVersionProbe extends Resource {
  allowCreate() { return true; }
  async post({ table, id, record, version, removeAt }) {
    const t = databases.flair[table];
    const rowId = id ?? record?.id;
    if (record || removeAt) {
      const c = {};
      await globalThis.transaction(c, async () => {
        c.transaction.timestamp = version ?? removeAt;
        if (record) await t.put({ ...record, id: rowId }, c);
        else await t.delete(rowId, c);
      });
    }
    const entry = await t.primaryStore.getEntry(rowId, { uncachedRead: true });
    return { version: entry?.version ?? null, value: entry?.value ?? null };
  }
}
