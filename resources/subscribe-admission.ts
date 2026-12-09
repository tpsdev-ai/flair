/**
 * subscribe-admission.ts — binds the MQTT SUBSCRIBE principal policy
 * (subscribe-admission-policy.ts) to this server: the policy reads the Agent
 * row as the server does, and a call that carries no context of its own is
 * decided on Harper's ambient context.
 *
 * Every module that exports a Resource class calls admitResourceSubscriptions()
 * on its exported classes after declaring them, so the replacement is in place
 * before Harper registers the export. The census test
 * (test/unit/surface-dormancy-contract.test.ts, contract:mqtt-resource-coverage)
 * fails for a registered class whose SUBSCRIBE is not admitted this way.
 */
import * as harper from "harper";
import { admitSubscribe, SHARED_AGENT_USERNAME, type SubscribeAdmissionDeps } from "./subscribe-admission-policy.js";

/** A function declaration, so a module that calls admitResourceSubscriptions() during an import cycle still finds it. */
function serverDeps(): SubscribeAdmissionDeps {
  return {
    read: (id: string) => (harper as any).databases.flair.Agent.get(id, {}),
    ambientContext: () => (harper as any).getContext?.(),
    sharedAgentUsername: SHARED_AGENT_USERNAME,
  };
}

/** Admit each class's MQTT SUBSCRIBE through the principal policy (admitSubscribe). */
export function admitResourceSubscriptions(...classes: unknown[]): void {
  const deps = serverDeps();
  for (const cls of classes) admitSubscribe(cls, deps);
}
