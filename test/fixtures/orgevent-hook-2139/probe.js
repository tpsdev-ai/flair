import { OrgEvent } from "./OrgEvent.js";
import { Resource, databases } from "harper";

// Test-only verbs bypass OrgEvent's guards and never write a row.
//
// The observation is kept in module scope: Harper 5.4.6 persists a property
// assigned to the resource instance into the addressed row, which would break
// the integration test's unchanged-row assertion.
let promised;
export class OrgEventHookProbe extends OrgEvent {
  async allowCreate(user, body, context) {
    promised = typeof body?.then === "function";
    return super.allowCreate(user, body, context);
  }
  async allowUpdate(user, body, context) {
    promised = typeof body?.then === "function";
    return super.allowUpdate(user, body, context);
  }
  post() { return { verbReached: true, promised }; }
  put() { return { verbReached: true, promised }; }
}

/** Test-only: report an id's stored version, plant a row at an explicit
 *  (ahead-of-clock) version, or remove one at such a version. */
export class OrgEventVersionProbe extends Resource {
  allowCreate() { return true; }
  async post({ id, record, version, removeAt } = {}) {
    const table = databases.flair.OrgEvent;
    if (record || removeAt) {
      const c = {};
      await globalThis.transaction(c, async () => {
        c.transaction.timestamp = version ?? removeAt;
        if (record) await table.put({ ...record, id }, c);
        else await table.delete(id, c);
      });
      return { written: true };
    }
    const entry = await table.primaryStore.getEntry(id, { uncachedRead: true });
    return { version: entry?.version ?? null };
  }
}
