import { Resource, databases, transaction } from "harper";
import { keepStartTime } from "./request-transaction.js";

class Rollback extends Error {}

/** Test-only: in an owned transaction, read a Memory row, stage a put of it,
 *  then ask for the transaction's start time ({@link keepStartTime}). That call
 *  must refuse, because the transaction already holds a staged write. The
 *  transaction is rolled back, so a caller asserts the stored row and its
 *  version did not change. */
export class WriteBackStagedRefusalProbe extends Resource {
  allowCreate() { return true; }
  async post({ id } = {}) {
    const ctx = {};
    let name = null;
    let reason = null;
    try {
      await transaction(ctx, async () => {
        const row = await databases.flair.Memory.get(id, ctx);
        await databases.flair.Memory.put({ ...row }, ctx);
        try {
          keepStartTime(ctx);
        } catch (error) {
          name = error?.name ?? String(error);
          reason = error?.message ?? null;
        }
        throw new Rollback("the probe rolls back its staged write");
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    return { name, reason };
  }
}
