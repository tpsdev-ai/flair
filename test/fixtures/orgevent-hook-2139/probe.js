import { OrgEvent } from "./OrgEvent.js";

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
