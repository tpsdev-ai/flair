/**
 * subscribe-admission-policy.ts — the principal policy for an MQTT SUBSCRIBE
 * to a registered Resource class that is not a table (flair#2084).
 *
 * An established MQTT session hands each SUBSCRIBE (a new topic, or a repeat
 * of one it already holds) to the matched resource's static `subscribe()`
 * (Harper's DurableSubscriptionsSession), so no HTTP layer sees it. The
 * replacement static this module builds reads the principal policy for the
 * session's verified principal on every call, and throws the policy's named
 * refusal before Harper's own permission checks run; an admitted call goes to
 * the class's own subscribe() with the same receiver and arguments. It can
 * only refuse.
 *
 * The principal comes from what Harper and the HTTP gate verified, never from
 * a protocol fallback: the gate's annotation on the session's HTTP request
 * (`tpsAgent`), otherwise the Harper user the session authenticated. A request
 * that presented a credential flair verifies (presentsCredential) and resolved
 * to neither is refused (`principal_unresolved`), never treated as anonymous.
 *
 * Scope: it decides SUBSCRIBE packets that arrive after a kind change was
 * committed. It does not decide a publish to a non-table resource, and it does
 * not end a subscription admitted before the change. Tables are decided by
 * guardTableSubscriptions (table-subscription-policy.ts) and are never wrapped here.
 *
 * Dependency-free (no `harper`): resources/subscribe-admission.ts binds it.
 */
import { requirePrincipalPolicy, refusePrincipal, type PrincipalPolicyRefusal } from "./principal-policy.js";
import { harperCallContexts } from "./table-subscription-policy.js";

/**
 * The shared de-elevated Harper user of TPS-Ed25519 requests (agent-auth.ts
 * FLAIR_AGENT_USERNAME; a unit test pins the two equal). Kept here so the
 * binding module does not load agent-auth.
 */
export const SHARED_AGENT_USERNAME = "flair-agent";

/** The layer a refusal by this check names in the server log. */
export const SUBSCRIBE_ADMISSION_LAYER = "resource-subscribe";

/** Set on a class whose static subscribe() this module replaced. */
export const SUBSCRIBE_ADMISSION: unique symbol = Symbol.for("flair.subscribeAdmission");

/** On a replacement: the subscribe() it delegates to. */
const ADMITTED_TARGET: unique symbol = Symbol.for("flair.subscribeAdmission.target");

export interface SubscribeAdmissionDeps {
  /** The principal policy's read of one Agent row. */
  read: (id: string) => Promise<unknown>;
  /** The ambient context, for a call whose arguments carry none. */
  ambientContext: () => unknown;
  /** The shared de-elevated Harper user of TPS-Ed25519 requests: never a principal by itself. */
  sharedAgentUsername: string;
}

function headerOf(request: any, name: string): string {
  const value = request?.headers?.get?.(name) ?? request?.headers?.asObject?.[name] ?? "";
  return typeof value === "string" ? value : String(value);
}

/**
 * True iff the HTTP request presented a credential flair itself verifies: a
 * TPS-Ed25519 Authorization header (flair's own scheme, which the gate
 * verifies or refuses), or a credential the gate verified on this request
 * (`_tpsAuthVerified`). A Basic or Bearer header, or a session cookie, that
 * Harper resolved to no user (a stale browser cookie, a co-hosted
 * component's own credential) is not one: Harper's permission checks decide
 * that request, as they did before the policy.
 */
export function presentsCredential(request: unknown): boolean {
  if (!request || typeof request !== "object") return false;
  if ((request as { _tpsAuthVerified?: unknown })._tpsAuthVerified === true) return true;
  return /^TPS-Ed25519(?:\s|$)/i.test(headerOf(request, "authorization"));
}

/**
 * The refusal for a subscriber in `context`, or null when the policy admits it
 * or the context names no principal and presented no credential (Harper's own
 * permission checks then decide, as before).
 */
export async function subscribeAdmissionRefusal(context: unknown, deps: SubscribeAdmissionDeps): Promise<PrincipalPolicyRefusal | null> {
  if (context === null || typeof context !== "object") return null;
  const raw = (context as { request?: unknown }).request;
  const request = raw !== null && typeof raw === "object" ? (raw as any) : null;
  const decide = async (principal: string): Promise<PrincipalPolicyRefusal | null> => {
    const decision = await requirePrincipalPolicy(principal, deps.read, { missing: "allow", layer: SUBSCRIBE_ADMISSION_LAYER });
    return decision.ok ? null : decision.refusal;
  };
  // The HTTP gate's verified annotation (TPS-Ed25519, or a Basic administrator path).
  if (request && request.tpsAgent) return decide(String(request.tpsAgent));
  // The Harper user the session authenticated (Basic, an operation token, a session cookie, or an MQTT CONNECT).
  const user = (context as { user?: any }).user ?? request?.user;
  const username = typeof user?.username === "string" ? user.username : "";
  if (username !== "" && username !== deps.sharedAgentUsername) return decide(username);
  if (request && presentsCredential(request)) return refusePrincipal(username || "(unresolved)", SUBSCRIBE_ADMISSION_LAYER, "unresolved");
  return null;
}

/** Harper reads `reliesOnPrototype` off its static entry functions; the replacement keeps it. */
function carryMarker<T extends Function>(replacement: T, inherited: Function): T {
  const marker = (inherited as { reliesOnPrototype?: unknown }).reliesOnPrototype;
  if (marker !== undefined) Object.defineProperty(replacement, "reliesOnPrototype", { value: marker });
  return replacement;
}

/**
 * Replace the static subscribe() of `cls` with one that decides the principal
 * policy first (subscribeAdmissionRefusal) for every context Harper takes from
 * the call's arguments and for the context argument itself, then delegates. Idempotent per class; a subclass of an
 * admitted class gets its own replacement that delegates past the parent's, so
 * one call is decided once. Returns false for a value with no static
 * subscribe() (nothing to decide) and for a table (decided by
 * guardTableSubscriptions).
 */
export function admitSubscribe(cls: unknown, deps: SubscribeAdmissionDeps): boolean {
  if (typeof cls !== "function") return false;
  if (Object.prototype.hasOwnProperty.call(cls, SUBSCRIBE_ADMISSION)) return true;
  const c = cls as any;
  // A table is never wrapped here: guardTableSubscriptions decides its
  // subscriptions. A Resource class wrongly skipped is caught by the census
  // coverage contract (contract:mqtt-resource-coverage), not at load time.
  if (c.tableName !== undefined || c.databaseName !== undefined) return false;
  const current = c.subscribe;
  if (typeof current !== "function") return false;
  const target: Function = current[ADMITTED_TARGET] ?? current;
  const admitted = {
    async subscribe(this: unknown, ...args: unknown[]) {
      // The contexts Harper reads from these arguments, and the context
      // argument itself (MQTT passes the session's), each decided: any one
      // refusal refuses the call.
      const contexts = harperCallContexts("subscribe", args).map((source) => (source.from === "argument" ? source.value : deps.ambientContext()));
      if (args[1] !== null && typeof args[1] === "object" && !contexts.includes(args[1])) contexts.push(args[1]);
      for (const context of contexts) {
        const refusal = await subscribeAdmissionRefusal(context, deps);
        if (refusal) throw refusal;
      }
      return target.apply(this, args);
    },
  }.subscribe;
  Object.defineProperty(admitted, ADMITTED_TARGET, { value: target });
  Object.defineProperty(c, "subscribe", { value: carryMarker(admitted, current), writable: true, configurable: true, enumerable: true });
  Object.defineProperty(c, SUBSCRIBE_ADMISSION, { value: true });
  return true;
}
