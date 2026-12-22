import { Resource, databases } from "harper";

/** Test-only: report the version a committed row is stored at (the value
 *  Harper compares when it decides whether a staged write lands), plant a row
 *  at an explicit version, or remove one at such a version. */
export class WriteBackVersionProbe extends Resource {
  allowCreate() { return true; }
  async post({ table, id, record, version, removeAt }) {
    const t = databases.flair[table];
    if (record || removeAt) {
      const c = {};
      await globalThis.transaction(c, async () => {
        c.transaction.timestamp = version ?? removeAt;
        if (record) await t.put({ ...record, id: id ?? record.id }, c);
        else await t.delete(id, c);
      });
      return { written: true };
    }
    const entry = await t.primaryStore.getEntry(id, { uncachedRead: true });
    return { version: entry?.version ?? null };
  }
}
