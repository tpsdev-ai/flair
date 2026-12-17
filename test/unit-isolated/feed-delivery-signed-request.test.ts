/**
 * feed-delivery-signed-request.test.ts — a TPS-Ed25519 signed feed request the
 * HTTP gate did not annotate reaches the delivery check
 * (resources/feed-delivery.ts) through the real per-resource verifier.
 *
 * FeedMemories and FeedSouls are driven with real Ed25519-signed requests: the
 * real allowVerified() and resolveAgentAuth() admit the request, the real
 * verifyAgentRequest() records its result on the request, and connect() binds
 * the subscriber from that record (signedFeedSubscriber()). The test sets
 * neither the gate's annotations nor the verifier's record itself.
 *
 * Isolated: this file owns its `harper` mock and loads the real
 * resources/agent-auth.ts, which test/unit-isolated/memory-feed-connect-scope.test.ts
 * replaces with a mock. The signing setup follows
 * test/unit-isolated/admin-decision-verified-row.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { generateKeyPairSync, randomUUID, sign as edSign } from "node:crypto";
import { createFakeReplayNonceTable, ensureGlobalHarperTransaction } from "../helpers/fake-replay-store.ts";

const savedAdminAgents = process.env.FLAIR_ADMIN_AGENTS;
delete (process.env as any).FLAIR_ADMIN_AGENTS;

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_B64 = Buffer.from((publicKey.export({ format: "jwk" }) as any).x, "base64url").toString("base64");
const AGENT = "feed-signed-agent";

/** The subscriber's stored Agent row, as the next read returns it. */
let agentRow: any = null;
/** Agent table reads in the current case. */
let agentReads = 0;
/** Lookups of the shared `flair-agent` account in the current case. */
let accountLookups = 0;
/** The table subscription the feed under test opens. */
let subscription: any = null;

const subscribable = { subscribe: async () => subscription };

mock.module("harper", () => ({
  databases: {
    flair: {
      Agent: {
        get: async (id: string) => {
          agentReads++;
          return id === AGENT && agentRow ? { ...agentRow } : null;
        },
      },
      Memory: { ...subscribable, get: async () => null, async *search() {} },
      Soul: subscribable,
      InstructionVersion: { validate() {}, create() {}, async *search() {} },
      ReplayNonce: createFakeReplayNonceTable(),
    },
  },
  Resource: class {},
  server: {
    http: () => {},
    // An unprovisioned answer: a lookup would end a non-admin feed with 503.
    getUser: async () => {
      accountLookups++;
      return null;
    },
  },
}));

const { FeedMemories } = await import("../../resources/MemoryFeed.ts");
const { FeedSouls } = await import("../../resources/SoulFeed.ts");

let restoreTransaction: () => void = () => {};
beforeAll(() => { restoreTransaction = ensureGlobalHarperTransaction(); });
afterAll(() => {
  restoreTransaction();
  if (savedAdminAgents === undefined) delete (process.env as any).FLAIR_ADMIN_AGENTS;
  else process.env.FLAIR_ADMIN_AGENTS = savedAdminAgents;
});

beforeEach(() => {
  agentRow = null;
  agentReads = 0;
  accountLookups = 0;
  subscription = null;
});

const row = (role: string) => ({ id: AGENT, publicKey: PUBLIC_B64, status: "active", role });

/** A request carrying a TPS-Ed25519 signature for `method` and `path`, and no gate annotation. */
function signedRequest(method: string, path: string): any {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${AGENT}:${ts}:${nonce}:${method}:${path}`;
  const sig = edSign(null, Buffer.from(payload), privateKey).toString("base64");
  const headers = new Map<string, string>([
    ["host", "localhost"],
    ["authorization", `TPS-Ed25519 ${AGENT}:${ts}:${nonce}:${sig}`],
  ]);
  return {
    url: path,
    method,
    headers: {
      get: (n: string) => headers.get(n.toLowerCase()) ?? null,
      set: (n: string, v: string) => { headers.set(n.toLowerCase(), v); },
      asObject: {},
    },
  };
}

/** A table subscription the test drives: push() queues an event, a read waits while none is queued, end() closes it. */
function drivenSubscription() {
  const queue: any[] = [];
  let waiting: ((result: IteratorResult<any>) => void) | null = null;
  const sub = {
    closed: false,
    push(event: any) {
      if (sub.closed) return;
      if (waiting) {
        const wake = waiting;
        waiting = null;
        wake({ value: event, done: false });
      } else queue.push(event);
    },
    end() {
      if (sub.closed) return;
      sub.closed = true;
      queue.length = 0;
      if (waiting) {
        const wake = waiting;
        waiting = null;
        wake({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<any>> =>
          queue.length > 0 ? Promise.resolve({ value: queue.shift(), done: false })
          : sub.closed ? Promise.resolve({ value: undefined, done: true })
          : new Promise((resolve) => { waiting = resolve; }),
        return: async () => { sub.end(); return { value: undefined, done: true }; },
      };
    },
  };
  return sub;
}

/** A put of the subscriber's own record. */
const ownEvent = (n: number) => ({ type: "put", id: `e-${n}`, value: { id: `e-${n}`, agentId: AGENT, visibility: "private" } });

/**
 * Admit a signed request through the feed's allowRead(), then open the feed's
 * connect() on the same request, as Harper does for a subscription.
 */
async function admitAndOpen(Feed: any, path: string) {
  const request = signedRequest("GET", path);
  const context = { request };
  const resource: any = new Feed();
  resource.getContext = () => context;
  const admitted = await resource.allowRead();
  const sub = drivenSubscription();
  subscription = sub;
  const stream = resource.connect(null, {});
  return { request, admitted, stream, sub };
}

/** The error the stream's next read rejects with, or null when it resolves. */
const nextError = (stream: any) => stream.next().then(() => null, (error: any) => error);

for (const [name, Feed] of [["FeedMemories", FeedMemories], ["FeedSouls", FeedSouls]] as const) {
  describe(`${name}: a signed request admitted by the per-resource verifier`, () => {
    const path = `/${name}/`;

    test("is delivered to after its Agent row is read again, and its shared account is not looked up", async () => {
      agentRow = row("agent");
      const { request, admitted, stream, sub } = await admitAndOpen(Feed, path);
      expect(admitted).toBe(true);
      expect(request.tpsAgent, "no gate annotation").toBeUndefined();
      expect(request._flairAgentAuth, "the verifier's record on the request").toEqual({ agentId: AGENT, isAdmin: false });
      const readsAtAdmission = agentReads;

      sub.push(ownEvent(1));
      expect((await stream.next()).value?.id).toBe("e-1");
      sub.push(ownEvent(2));
      expect((await stream.next()).value?.id).toBe("e-2");
      expect(agentReads - readsAtAdmission, "Agent reads by the delivery check for two events").toBe(2);
      expect(accountLookups, "shared-account lookups").toBe(0);
      stream.end();
      expect(sub.closed).toBe(true);
    });

    test("ends when a status change on its Agent row refuses it after admission", async () => {
      agentRow = row("agent");
      const { stream, sub } = await admitAndOpen(Feed, path);
      sub.push(ownEvent(1));
      expect((await stream.next()).value?.id).toBe("e-1");

      agentRow = { ...row("agent"), status: "deactivated" };
      sub.push(ownEvent(2));
      const error = await nextError(stream);
      expect({ status: error?.statusCode, code: error?.code }, "the refusal that ended the stream").toEqual({ status: 401, code: "principal_deactivated" });
      expect(await stream.next()).toEqual({ value: undefined, done: true });
      expect(sub.closed, "the table subscription was ended").toBe(true);
      expect(accountLookups, "shared-account lookups").toBe(0);
    });

    test("admitted as an administrator, ends when its Agent row no longer carries the admin role", async () => {
      agentRow = row("admin");
      const { request, stream, sub } = await admitAndOpen(Feed, path);
      expect(request._flairAgentAuth, "the verifier's record on the request").toEqual({ agentId: AGENT, isAdmin: true });
      sub.push(ownEvent(1));
      expect((await stream.next()).value?.id).toBe("e-1");

      agentRow = row("agent");
      sub.push(ownEvent(2));
      const error = await nextError(stream);
      expect({ status: error?.statusCode, code: error?.code }, "the refusal that ended the stream").toEqual({ status: 403, code: "feed_admin_revoked" });
      expect(await stream.next()).toEqual({ value: undefined, done: true });
      expect(sub.closed, "the table subscription was ended").toBe(true);
      expect(accountLookups, "shared-account lookups").toBe(0);
    });
  });
}
