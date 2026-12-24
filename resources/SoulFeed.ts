import { Resource, databases } from 'harper';
import { allowVerified, resolveAgentAuth } from './agent-auth.js';
import { subscribeInProcess } from './table-subscription-policy.js';
import { feedStream, signedFeedSubscriber, type FeedHandle, type FeedStream } from './feed-delivery.js';
import { wholePathId } from './path-id.js';

export class FeedSouls extends Resource {
  /** No ending is cut from the path (path-id.ts, flair#3562). The stream carries every soul, whatever id the path has. */
  static parsePath = wholePathId;

  // Self-authorize the subscription via the Ed25519 agent verify (auth reshape
  // removes the gate's admin elevation). FeedSouls extends Resource (not a Table),
  // so getContext().request is reachable in allow* — same pattern as SemanticSearch.
  async allowRead(): Promise<boolean> {
    return allowVerified((this as any).getContext?.());
  }

  // Before each event is delivered, a subscriber admitted through a
  // TPS-Ed25519 signature is checked again, and a refusal ends the stream
  // (feedStream() and checkFeedSubscriber() in resources/feed-delivery.ts).
  connect(target: any, incomingMessages: any): FeedStream<any> {
    const context = (this as any).getContext?.();
    return feedStream(context, (feed) => soulFeedEvents(feed, context, target, incomingMessages));
  }
}

/** FeedSouls.connect()'s events, before the delivery check. */
async function* soulFeedEvents(feed: FeedHandle, context: any, target: any, incomingMessages: any) {
  feed.bind(signedFeedSubscriber(context, await resolveAgentAuth(context)));
  const subscription = feed.track(await subscribeInProcess((databases as any).flair.Soul, target));

  if (!incomingMessages) {
    return;
  }

  for await (const event of subscription) {
    yield event;
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(FeedSouls);
