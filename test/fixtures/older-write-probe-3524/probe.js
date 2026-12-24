// older-write-probe-3524 — TEST-ONLY resource for
// test/integration/older-write-guard-3524.test.ts.
//
// test/helpers/component-with-replay-probe.ts copies this file into a PRIVATE
// composed copy of the built component as dist/resources/zz-older-write-probe-3524.js.
// Nothing under resources/ references it and it is never packed or shipped.
//
// POST with `create` creates that memory from inside the process, with no
// request transaction. POST with `composed` puts that memory into the transaction
// of a caller that also writes a Soul row. Any other POST writes one row the way
// the operations API does: one transaction, a read, then a patch (or a put). The
// `older-write` pause point holds it before its commit, so its start time is
// older than its commit.
import { Resource, databases, transaction } from "harper";
import { Memory } from "./Memory.js";
import { withComposedWriteTransaction } from "./request-transaction.js";
import { txnPausePoint } from "./txn-pause-point.js";

export class OlderWriteProbe3524 extends Resource {
  allowCreate(user) { return user?.role?.permission?.super_user === true; }
  async post(data) {
    if (data.create) return new Memory(null, {}).post(data.create);
    if (data.composed) {
      return withComposedWriteTransaction({}, async (shared) => {
        await databases.flair.Soul.put(data.beside, shared);
        const result = await Memory.put(data.composed, shared);
        return result instanceof Response ? { refused: result.status } : { stored: true };
      });
    }
    const table = databases.flair[data.table];
    const context = {};
    await transaction(context, async () => {
      await table.get(String(data.id), context);
      if (data.put) await table.put(data.put, context);
      else await table.patch(data.patch, context);
      const held = txnPausePoint("older-write");
      if (held) await held;
    });
    return { committed: true };
  }
}
