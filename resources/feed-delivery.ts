/**
 * feed-delivery.ts — the delivery check and stream lifecycle shared by
 * FeedMemories.connect() (resources/MemoryFeed.ts) and FeedSouls.connect()
 * (resources/SoulFeed.ts).
 *
 * A feed request is admitted once, when it opens. For a subscriber admitted
 * through a TPS-Ed25519 signature, checkFeedSubscriber() decides again, before
 * each event is delivered, whether that subscriber may still receive it; a
 * refusal ends the stream. Nothing is cached between checks.
 *
 * Not a resource: this module exports only functions, so Harper registers no
 * endpoint from it.
 */
import { databases, server } from "harper";
import { requirePrincipalPolicy, type PrincipalPolicyRefusal } from "./principal-policy.js";
import { agentIsAdmin } from "./agent-admin.js";
import { isPrincipalDeactivated } from "../src/lib/principal-status.js";
import { FLAIR_AGENT_USERNAME, agentAccountRefusalLine, isProvisionedAgentAccount } from "../src/lib/flair-agent-role.js";
import type { AgentAuthVerdict } from "./agent-auth.js";

/** The layer a delivery-time principal-policy refusal is logged under. */
const FEED_DELIVERY_LAYER = "feed-delivery";

/** A subscriber admitted through a TPS-Ed25519 signature. */
export interface SignedFeedSubscriber {
  agentId: string;
  /** Admitted as a flair administrator. */
  admin: boolean;
  /** Admitted as the shared `flair-agent` account (the HTTP gate's path for a non-admin agent). */
  agentAccount: boolean;
}

/**
 * The signed subscriber a feed request was admitted as, or null when the
 * caller was not admitted through a signature (a Harper-authenticated
 * operator, an in-process call). Read from what the server recorded on the
 * request at admission, never from a header or from event data: the HTTP
 * gate's verified annotation, or the per-resource Ed25519 verifier's result
 * when the gate did not annotate the request.
 */
export function signedFeedSubscriber(context: unknown, auth: AgentAuthVerdict): SignedFeedSubscriber | null {
  if (auth.kind !== "agent") return null;
  const c = (context as any)?.request ?? context;
  if (c === null || typeof c !== "object") return null;
  if (c.tpsAgentAdminFromVerifiedRow === true && c.tpsAgent != null) {
    return { agentId: auth.agentId, admin: auth.isAdmin, agentAccount: !auth.isAdmin };
  }
  const verified = c.tpsAgent == null ? c._flairAgentAuth : null;
  if (verified !== null && typeof verified === "object" && verified.agentId === auth.agentId) {
    return { agentId: auth.agentId, admin: auth.isAdmin, agentAccount: false };
  }
  return null;
}

/** The subscriber's Agent record, read as the server: the empty context carries no caller. */
function readAgentRow(agentId: string): Promise<unknown> {
  return (databases as any).flair.Agent.get(agentId, {});
}

function feedRefusal(statusCode: number, code: string, message: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code });
}

/**
 * Decide, now, whether `subscriber` may still receive feed events. Its Agent
 * record is read again and must pass the principal policy with a record
 * present (the policy's own refusal is thrown: a surface or unrecognised kind,
 * a missing record, a failed read) and must not be deactivated (401
 * `principal_deactivated`). A subscriber admitted as an administrator must
 * still be one (403 `feed_admin_revoked`). A subscriber admitted as the
 * `flair-agent` account needs that account, looked up now, to be the
 * provisioned account (503 `agent_account_unavailable`; a failed lookup
 * included). Returns when the subscriber may receive events.
 */
export async function checkFeedSubscriber(subscriber: SignedFeedSubscriber): Promise<void> {
  const { agentId } = subscriber;
  const policy = await requirePrincipalPolicy(agentId, readAgentRow, { missing: "deny", layer: FEED_DELIVERY_LAYER });
  if (!policy.ok) throw policy.refusal as PrincipalPolicyRefusal;
  if (isPrincipalDeactivated(policy.record as { status?: unknown })) {
    console.error(`[flair] feed ended: principal=${JSON.stringify(agentId)} reason=deactivated`);
    throw feedRefusal(401, "principal_deactivated", "the subscriber's principal is deactivated, so the feed was ended");
  }
  if (subscriber.admin && !agentIsAdmin(agentId, policy.record)) {
    console.error(`[flair] feed ended: principal=${JSON.stringify(agentId)} reason=admin-revoked`);
    throw feedRefusal(403, "feed_admin_revoked", "the subscriber is no longer an administrator, so its administrator feed was ended; open the feed again");
  }
  if (subscriber.agentAccount) {
    let account: unknown = null;
    let readError: unknown = null;
    try {
      account = await (server as any).getUser(FLAIR_AGENT_USERNAME, null);
    } catch (error) {
      readError = error;
    }
    if (!isProvisionedAgentAccount(account)) {
      console.error(`[flair-agent-role] ${agentAccountRefusalLine(account, readError)}`);
      throw feedRefusal(503, "agent_account_unavailable", "the flair-agent account is unavailable, so the feed was ended");
    }
  }
}

/** What a feed's event source uses to tell the stream about its subscriber and table subscription. */
export interface FeedHandle {
  /** The subscriber checkFeedSubscriber() decides before each event; null for none. */
  bind(subscriber: SignedFeedSubscriber | null): void;
  /** The feed's table subscription, returned unchanged; end() ends it, at once when end() has already run. */
  track<S>(subscription: S): S;
}

/** A feed's stream: async-iterable (it is its own iterator), with an idempotent end(). */
export interface FeedStream<T> extends AsyncIterableIterator<T> {
  end(): void;
  /** True once end() has run. Harper does not register a live subscription that is already closed. */
  readonly closed: boolean;
}

/** End a table subscription: its end(), close() or return(), the first it has. */
function endSubscription(subscription: any): void {
  try {
    if (typeof subscription?.end === "function") subscription.end();
    else if (typeof subscription?.close === "function") subscription.close();
    else if (typeof subscription?.return === "function") Promise.resolve(subscription.return()).catch(() => {});
  } catch (error) {
    console.error("[flair] feed: ending the table subscription failed", error);
  }
}

/**
 * The stream a feed's connect() returns. `source` yields the events the
 * feed's own record checks allow; before each one is delivered, the bound
 * subscriber is decided by checkFeedSubscriber(), and a refusal ends the
 * stream with that error, so no later event is delivered.
 *
 * end() is idempotent: it stops delivery and ends the tracked table
 * subscription, which wakes a pending read; `closed` is true from then on.
 * return() and throw() call it, as does the request's abort signal when the
 * context carries one (a signal already aborted ends the stream before it is
 * returned, so it is returned closed). When the
 * stream finishes for any reason it calls its own current end(), so a wrapper
 * installed on end() runs.
 */
export function feedStream<T>(context: unknown, source: (feed: FeedHandle) => AsyncIterable<T>): FeedStream<T> {
  let stopped = false;
  let subscriber: SignedFeedSubscriber | null = null;
  let subscription: unknown = null;
  const c = (context as any)?.request ?? context;
  const signal: AbortSignal | undefined = typeof c?.signal?.addEventListener === "function" ? c.signal : undefined;
  const onAbort = () => stream.end();

  const handle: FeedHandle = {
    bind(s) {
      subscriber = s;
    },
    track(s) {
      subscription = s;
      if (stopped) endSubscription(s);
      return s;
    },
  };

  async function* deliver(): AsyncGenerator<T> {
    try {
      for await (const event of source(handle)) {
        if (stopped) return;
        if (subscriber !== null) await checkFeedSubscriber(subscriber);
        if (stopped) return;
        yield event;
      }
    } finally {
      stream.end();
    }
  }

  const iterator = deliver();
  const stream: FeedStream<T> = {
    end() {
      if (stopped) return;
      stopped = true;
      signal?.removeEventListener("abort", onAbort);
      if (subscription !== null) endSubscription(subscription);
    },
    get closed() {
      return stopped;
    },
    next: () => iterator.next(),
    return(value?: any) {
      stream.end();
      return iterator.return(value);
    },
    throw(error?: unknown) {
      stream.end();
      return iterator.throw(error);
    },
    [Symbol.asyncIterator]() {
      return stream;
    },
  };
  if (signal?.aborted) stream.end();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return stream;
}
