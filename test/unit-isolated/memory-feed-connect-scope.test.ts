/**
 * FeedMemories.connect(): the loop that decides what a non-admin subscriber
 * receives, checked without Harper's `rowFilter`. Isolated: owns the harper
 * mock for MemoryFeed.ts.
 *
 * The mocked table subscription IGNORES the `rowFilter` it is given and yields
 * the crafted events exactly as listed, as a host Harper that does not honour
 * `rowFilter` would. The assertions below are therefore about connect()
 * alone: which events its loop delivers (a `put`/`invalidate` whose value is
 * an object), when it decides from the event's own `agentId` and
 * `visibility`, when it re-reads the stored row by id instead, and which of
 * the caller's options reach the table subscription request. The real-Harper
 * behaviour of both layers together is covered by
 * test/integration/feed-read-scope.test.ts.
 *
 * The `feed-delivery.lookup-failure-and-cleanup` cases cover, through
 * FeedMemories.connect(), the delivery check's decisions (failed lookups
 * included) and the stream's internal cleanup (resources/feed-delivery.ts):
 * the table subscription is ended, a pending read finishes, and Harper's
 * live-subscription registry holds no ended stream. The wire behaviour, which
 * streams end and what they deliver over SSE and WebSocket on both feeds, is
 * covered by test/integration/feed-delivery-auth.test.ts.
 */
import { describe, expect, test, beforeEach, mock } from "bun:test";
import { resolve } from "node:path";
import { FLAIR_AGENT_PERMISSION, FLAIR_AGENT_ROLE_NAME, FLAIR_AGENT_USERNAME } from "../../src/lib/flair-agent-role.ts";

const READER = "reader";
const WRITER = "writer";

let stored: Map<string, any>;
let failingReads: Set<string>;
let reads: string[];
let events: any[];
let lastRequest: any;
let skillVersionHead: any;
// The delivery check's reads (resources/feed-delivery.ts).
let verdict: any;
let agentRows: Map<string, any>;
let agentReadError: Error | null;
let account: any;
let accountError: Error | null;
/** While set, an account lookup waits for it before it answers. */
let accountHold: Promise<void> | null;
/** Called when an account lookup starts. */
let onAccountLookup: (() => void) | null;
let subscribeImpl: ((request: any) => any) | null;

const databasesMock = {
  flair: {
    Agent: {
      get: async (id: string) => {
        if (agentReadError) throw agentReadError;
        return agentRows.get(id);
      },
    },
    InstructionVersion: { validate() {}, create() {}, async *search() { if (skillVersionHead) yield skillVersionHead; } },
    Memory: {
      async *search(query: any) {
        for (const row of stored.values()) {
          if (query.conditions.every((c: any) => row[c.attribute] === c.value)) yield row;
        }
      },
      get: async (id: string) => {
        reads.push(id);
        if (failingReads.has(id)) throw new Error("storage unavailable");
        return stored.get(id);
      },
      subscribe: async (request: any) => {
        lastRequest = request;
        if (subscribeImpl) return subscribeImpl(request);
        const queued = events.slice();
        return (async function* () {
          for (const event of queued) yield event;
        })();
      },
    },
  },
};

mock.module("harper", () => ({
  databases: databasesMock,
  Resource: class {},
  server: {
    http: () => {},
    getUser: async () => {
      onAccountLookup?.();
      if (accountHold) await accountHold;
      if (accountError) throw accountError;
      return account;
    },
  },
}));

mock.module("../../resources/agent-auth.ts", () => ({
  allowVerified: async () => true,
  resolveAgentAuth: async () => verdict,
}));

const { FeedMemories } = await import("../../resources/MemoryFeed.ts");

// Harper's own live-subscription registry, with its logger and its user-change
// source replaced, so a registration check uses Harper's registration
// condition and registry count.
const HARPER_DIST = resolve(import.meta.dir, "../../node_modules/harper/dist");
mock.module(`${HARPER_DIST}/utility/logging/harper_logger.js`, () => ({
  __esModule: true,
  default: { error() {}, warn() {}, info() {}, trace() {} },
}));
mock.module(`${HARPER_DIST}/security/user.js`, () => ({ onUserChange() {} }));
const { registerLiveSubscription, _liveSubscriptionCount: liveSubscriptionCount } = await import(
  `${HARPER_DIST}/server/liveSubscriptionAuth.js`
);

/** Register `stream` as Harper registers the result of a feed's connect(). */
function registerAsHarper(stream: any): { unregister: () => void } {
  return registerLiveSubscription({ subscription: stream, username: READER, recheck: async () => true });
}

/**
 * Subscribe as READER and return the ids of every delivered event. In Harper's
 * instance mode the caller's subscription request is connect()'s second
 * argument, so `callerRequest` is passed there.
 */
async function delivered(callerRequest: any = {}): Promise<string[]> {
  const feed: any = new (FeedMemories as any)();
  feed.getContext = () => undefined;
  const out: string[] = [];
  for await (const event of feed.connect(null, callerRequest)) out.push(event.id);
  return out;
}

const put = (id: string, value: any) => ({ type: "put", id, value });

/** The `flair-agent` account as this release provisions it. */
function provisionedAccount(role: string = FLAIR_AGENT_ROLE_NAME): any {
  return { active: true, username: FLAIR_AGENT_USERNAME, role: { role, permission: structuredClone(FLAIR_AGENT_PERMISSION) } };
}

/** A request context as the HTTP gate leaves it after verifying a signature (resources/auth-middleware.ts). */
function signedContext(agentId: string = READER, isAdmin = false): any {
  return { request: { tpsAgent: agentId, tpsAgentIsAdmin: isAdmin, tpsAgentAdminFromVerifiedRow: true } };
}

/** A table subscription the test drives: push() queues an event, a read waits while none is queued, end() closes it and counts every call in endCalls. */
function drivenSubscription() {
  const queue: any[] = [];
  let waiting: ((result: IteratorResult<any>) => void) | null = null;
  const sub = {
    closed: false,
    endCalls: 0,
    push(event: any) {
      if (sub.closed) return;
      if (waiting) {
        const wake = waiting;
        waiting = null;
        wake({ value: event, done: false });
      } else queue.push(event);
    },
    end() {
      sub.endCalls++;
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

/** FeedMemories.connect() with `context` as the resource context. */
function openStream(context: any, callerRequest: any = {}): any {
  const feed: any = new (FeedMemories as any)();
  feed.getContext = () => context;
  return feed.connect(null, callerRequest);
}

/** Read `stream` to its end: the delivered ids, and the error it ended with (null for none). */
async function drain(stream: any): Promise<{ ids: string[]; error: any }> {
  const ids: string[] = [];
  try {
    for await (const event of stream) ids.push(event.id);
    return { ids, error: null };
  } catch (error) {
    return { ids, error };
  }
}

beforeEach(() => {
  stored = new Map([
    ["w-private", { id: "w-private", agentId: WRITER, visibility: "private", content: "writer private" }],
    ["w-shared", { id: "w-shared", agentId: WRITER, visibility: "shared", content: "writer shared" }],
    ["r-private", { id: "r-private", agentId: READER, visibility: "private", content: "reader private" }],
    ["w-unset", { id: "w-unset", agentId: WRITER, content: "writer, stored without visibility" }],
  ]);
  failingReads = new Set();
  reads = [];
  events = [];
  lastRequest = undefined;
  skillVersionHead = undefined;
  verdict = { kind: "agent", agentId: READER, isAdmin: false };
  agentRows = new Map([[READER, { id: READER, name: READER, role: "agent" }]]);
  agentReadError = null;
  account = provisionedAccount();
  accountError = null;
  accountHold = null;
  onAccountLookup = null;
  subscribeImpl = null;
});

describe("FeedMemories.connect: partial events are decided from the stored row", () => {
  test("a partial put for another agent's private record, without visibility, is not delivered", async () => {
    events = [
      put("w-private", { id: "w-private", content: "writer private" }),
      put("w-private", { id: "w-private", agentId: WRITER, content: "writer private" }),
    ];
    expect(await delivered()).toEqual([]);
    expect(reads).toEqual(["w-private", "w-private"]);
  });

  test("a partial put for a record the reader may see is delivered after the stored row is read", async () => {
    events = [
      put("w-shared", { id: "w-shared", content: "writer shared" }),
      put("r-private", { id: "r-private", agentId: READER }),
    ];
    expect(await delivered()).toEqual(["w-shared", "r-private"]);
    expect(reads).toEqual(["w-shared", "r-private"]);
  });

  test("a partial put whose stored-row read fails is not delivered", async () => {
    failingReads.add("w-shared");
    events = [put("w-shared", { id: "w-shared", content: "writer shared" })];
    expect(await delivered()).toEqual([]);
    expect(reads).toEqual(["w-shared"]);
  });

  test("a partial put whose stored row is gone, or has no string agentId, is not delivered", async () => {
    stored.set("not-a-row", { id: "not-a-row", content: "no owner" });
    events = [
      put("gone", { id: "gone", content: "deleted meanwhile" }),
      put("not-a-row", { id: "not-a-row", content: "no owner" }),
    ];
    expect(await delivered()).toEqual([]);
    expect(reads).toEqual(["gone", "not-a-row"]);
  });
});

describe("FeedMemories.connect: full rows and other events", () => {
  test("a row carrying agentId and visibility is decided from the row, without a re-read", async () => {
    events = [
      put("w-private", stored.get("w-private")),
      put("w-shared", stored.get("w-shared")),
      put("r-private", stored.get("r-private")),
    ];
    expect(await delivered()).toEqual(["w-shared", "r-private"]);
    expect(reads).toEqual([]);
  });

  test("a row stored without a visibility field reads as org-open", async () => {
    events = [put("w-unset", stored.get("w-unset"))];
    expect(await delivered()).toEqual(["w-unset"]);
    expect(reads).toEqual(["w-unset"]);
  });

  test("delete, message and row-less events are not delivered", async () => {
    events = [
      { type: "delete", id: "r-private" },
      { type: "message", id: "r-private", value: { id: "r-private", agentId: READER, visibility: "private" } },
      put("r-private", null),
      { type: "put", value: { content: "no id" } },
    ];
    expect(await delivered()).toEqual([]);
  });

  test("the scoped subscription request carries only the read-scope rowFilter", async () => {
    await delivered();
    expect(Object.keys(lastRequest)).toEqual(["rowFilter"]);
    expect(typeof lastRequest.rowFilter).toBe("function");
    expect(lastRequest.rowFilter(stored.get("w-private"))).toBe(false);
    expect(lastRequest.rowFilter(stored.get("w-shared"))).toBe(true);
    expect(lastRequest.rowFilter(stored.get("r-private"))).toBe(true);
  });
});

describe("FeedMemories.connect: the caller's subscription options", () => {
  const callerFilter = () => true;

  test("only the allowlisted options are copied, and the server's rowFilter is set last", async () => {
    await delivered({
      id: "w-shared",
      isCollection: false,
      onlyChildren: false,
      startTime: 1_790_000_000_000,
      previousCount: 3,
      omitCurrent: true,
      rowFilter: callerFilter,
      eventFilter: callerFilter,
      filter: callerFilter,
      select: ["id"],
      rawEvents: true,
      listener: callerFilter,
      supportsTransactions: true,
      conditions: [{ attribute: "agentId", value: WRITER }],
      checkPermission: false,
      unknownOption: "dropped",
    });
    expect(Object.keys(lastRequest).sort()).toEqual(
      ["id", "isCollection", "onlyChildren", "omitCurrent", "previousCount", "rowFilter", "startTime"].sort(),
    );
    expect(lastRequest.id).toBe("w-shared");
    expect(lastRequest.startTime).toBe(1_790_000_000_000);
    expect(lastRequest.previousCount).toBe(3);
    expect(lastRequest.omitCurrent).toBe(true);
    expect(lastRequest.rowFilter).not.toBe(callerFilter);
    expect(lastRequest.rowFilter(stored.get("w-private"))).toBe(false);
  });

  test("an option with an unexpected type is dropped", async () => {
    await delivered({ id: { attribute: "agentId" }, startTime: "0", previousCount: Number.NaN, omitCurrent: "yes", isCollection: 1 });
    expect(Object.keys(lastRequest)).toEqual(["rowFilter"]);
  });

  test("a caller rowFilter or filter that admits everything is ignored", async () => {
    events = [put("w-private", stored.get("w-private")), put("w-shared", stored.get("w-shared"))];
    expect(await delivered({ rowFilter: callerFilter, filter: callerFilter, eventFilter: callerFilter })).toEqual(["w-shared"]);
    expect(lastRequest.rowFilter).not.toBe(callerFilter);
  });

  test("a history replay delivers an earlier version only while the record's stored row is readable", async () => {
    // Earlier versions carry their own agentId/visibility (shared at the time).
    const earlierShared = (id: string) => put(id, { id, agentId: WRITER, visibility: "shared", content: "earlier version" });
    stored.set("now-private", { id: "now-private", agentId: WRITER, visibility: "private", content: "private now" });
    stored.set("still-shared", { id: "still-shared", agentId: WRITER, visibility: "shared", content: "shared now" });
    failingReads.add("read-fails");
    events = [earlierShared("now-private"), earlierShared("deleted"), earlierShared("read-fails"), earlierShared("still-shared")];
    expect(await delivered({ startTime: 1 })).toEqual(["still-shared"]);
    expect(reads).toEqual(["now-private", "deleted", "read-fails", "still-shared"]);
    reads = [];
    expect(await delivered({ previousCount: 5 })).toEqual(["still-shared"]);
    expect(reads).toEqual(["now-private", "deleted", "read-fails", "still-shared"]);
  });
});


test("Feed replay withholds a closed payload once the successor expires", async () => {
  const root = { id: "root", agentId: WRITER, visibility: "shared", tags: ["skill"], skillSubjectId: "root", validTo: "2020-01-01T00:00:00.000Z" };
  const head = { id: "s1", agentId: WRITER, visibility: "shared", tags: ["skill"], skillSubjectId: "root", expiresAt: "2999-01-01T00:00:00.000Z" };
  stored.set("root", root);
  stored.set("s1", head);
  skillVersionHead = { subjectType: "skill", subjectId: "root", agentId: WRITER, visibility: "shared", kind: "update", memoryId: "s1" };
  events = [put("root", root)];
  expect(await delivered({ previousCount: 1 })).toEqual(["root"]);
  head.expiresAt = "2020-01-01T00:00:00.000Z";
  expect(await delivered({ previousCount: 1 })).toEqual([]);
});

describe("feed-delivery.lookup-failure-and-cleanup: the delivery check", () => {
  const readerPrivate = () => put("r-private", stored.get("r-private"));

  test("a caller not admitted through a signature is not re-read before delivery", async () => {
    agentRows.clear();
    events = [readerPrivate()];
    // A Basic credential the gate annotated carries no verified-row marker.
    expect(await drain(openStream({ request: { tpsAgent: READER, tpsAgentIsAdmin: false } }))).toEqual({ ids: ["r-private"], error: null });
  });

  test("an unchanged signed subscriber receives its events", async () => {
    events = [readerPrivate(), put("w-shared", stored.get("w-shared"))];
    expect(await drain(openStream(signedContext()))).toEqual({ ids: ["r-private", "w-shared"], error: null });
  });

  for (const [label, change, status, code] of [
    ["absent principal", () => agentRows.clear(), 403, "principal_missing"],
    ["failed Agent read", () => { agentReadError = new Error("storage unavailable"); }, 503, "principal_policy_unavailable"],
    ["deactivated principal", () => agentRows.set(READER, { id: READER, status: "deactivated" }), 401, "principal_deactivated"],
    ["surface principal", () => agentRows.set(READER, { id: READER, kind: "surface" }), 403, "surface_principal_dormant"],
    ["principal of an unrecognised kind", () => agentRows.set(READER, { id: READER, kind: "robot" }), 403, "principal_policy_invalid"],
    ["failed account lookup", () => { accountError = new Error("hdb_user unreadable"); }, 503, "agent_account_unavailable"],
    ["account under another role", () => { account = provisionedAccount("other_role"); }, 503, "agent_account_unavailable"],
    ["inactive account", () => { account = { ...provisionedAccount(), active: false }; }, 503, "agent_account_unavailable"],
  ] as const) {
    test(`a signed non-admin subscriber with a ${label} receives nothing: ${status} ${code}`, async () => {
      (change as () => void)();
      events = [readerPrivate()];
      const { ids, error } = await drain(openStream(signedContext()));
      expect(ids).toEqual([]);
      expect({ status: error?.statusCode, code: error?.code }).toEqual({ status, code });
    });
  }

  test("a signed administrator must still be one; it is not account-checked", async () => {
    verdict = { kind: "agent", agentId: READER, isAdmin: true };
    agentRows.set(READER, { id: READER, role: "admin" });
    account = null;
    events = [put("w-private", stored.get("w-private"))];
    expect(await drain(openStream(signedContext(READER, true)))).toEqual({ ids: ["w-private"], error: null });

    agentRows.set(READER, { id: READER, role: "agent" });
    const demoted = await drain(openStream(signedContext(READER, true)));
    expect(demoted.ids).toEqual([]);
    expect({ status: demoted.error?.statusCode, code: demoted.error?.code }).toEqual({ status: 403, code: "feed_admin_revoked" });

    agentRows.set(READER, { id: READER, role: "admin", status: "deactivated" });
    const deactivated = await drain(openStream(signedContext(READER, true)));
    expect({ ids: deactivated.ids, code: deactivated.error?.code }).toEqual({ ids: [], code: "principal_deactivated" });
  });

  test("a subscriber the per-resource Ed25519 verifier admitted is re-read; it is not account-checked", async () => {
    const fallback = () => ({ request: { _flairAgentAuth: { agentId: READER, isAdmin: false } } });
    account = null;
    events = [readerPrivate()];
    expect(await drain(openStream(fallback()))).toEqual({ ids: ["r-private"], error: null });
    agentRows.set(READER, { id: READER, status: "deactivated" });
    const { ids, error } = await drain(openStream(fallback()));
    expect({ ids, code: error?.code }).toEqual({ ids: [], code: "principal_deactivated" });
  });
});

describe("feed-delivery.lookup-failure-and-cleanup: the stream's lifecycle", () => {
  const readerEvent = (n: number) => put(`r-${n}`, { id: `r-${n}`, agentId: READER, visibility: "private" });

  test("a refusal is terminal: later events are never delivered and the table subscription is ended", async () => {
    const sub = drivenSubscription();
    subscribeImpl = () => sub;
    const stream = openStream(signedContext());
    sub.push(readerEvent(1));
    expect(await stream.next()).toEqual({ value: readerEvent(1), done: false });
    agentRows.set(READER, { id: READER, status: "deactivated" });
    sub.push(readerEvent(2));
    sub.push(readerEvent(3));
    let error: any = null;
    await stream.next().catch((e: any) => { error = e; });
    expect(error?.code).toBe("principal_deactivated");
    // The record is readable again; the ended stream stays ended.
    agentRows.set(READER, { id: READER, name: READER, role: "agent" });
    sub.push(readerEvent(4));
    expect(await stream.next()).toEqual({ value: undefined, done: true });
    expect(sub.closed).toBe(true);
  });

  test("end() wakes a pending read with done, ends the table subscription, and is idempotent", async () => {
    const sub = drivenSubscription();
    subscribeImpl = () => sub;
    const stream = openStream(signedContext());
    sub.push(readerEvent(1));
    expect((await stream.next()).value?.id).toBe("r-1");
    const pending = stream.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.end();
    stream.end();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(sub.closed).toBe(true);
    sub.push(readerEvent(2));
    expect(await stream.next()).toEqual({ value: undefined, done: true });
    stream.end();
    expect(sub.endCalls).toBe(1);
  });

  test("return() and throw() end the stream and its table subscription", async () => {
    for (const finish of [(s: any) => s.return(), (s: any) => s.throw(new Error("client gone")).catch(() => ({ done: true }))]) {
      const sub = drivenSubscription();
      subscribeImpl = () => sub;
      const stream = openStream(signedContext());
      const pending = stream.next();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const finished = finish(stream);
      expect(await pending).toEqual({ value: undefined, done: true });
      expect((await finished).done).toBe(true);
      expect(sub.closed).toBe(true);
    }
  });

  test("the request's abort signal ends the stream", async () => {
    const sub = drivenSubscription();
    subscribeImpl = () => sub;
    const aborter = new AbortController();
    const context = signedContext();
    context.request.signal = aborter.signal;
    const stream = openStream(context);
    const pending = stream.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    aborter.abort();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(sub.closed).toBe(true);
  });

  test("a stream whose request is already aborted is returned closed, and Harper does not register it", async () => {
    const aborter = new AbortController();
    aborter.abort();
    const context = signedContext();
    context.request.signal = aborter.signal;
    const stream = openStream(context);
    const before = liveSubscriptionCount();
    const registration = registerAsHarper(stream);
    try {
      expect(liveSubscriptionCount()).toBe(before);
    } finally {
      registration.unregister();
    }
    expect(stream.closed).toBe(true);
    expect(lastRequest).toBeUndefined();
    expect(await stream.next()).toEqual({ value: undefined, done: true });
  });

  test("an abort after registration and before the first event unregisters the stream", async () => {
    for (const reading of [false, true]) {
      const sub = drivenSubscription();
      subscribeImpl = () => sub;
      const aborter = new AbortController();
      const context = signedContext();
      context.request.signal = aborter.signal;
      const stream = openStream(context);
      const before = liveSubscriptionCount();
      const registration = registerAsHarper(stream);
      try {
        expect(liveSubscriptionCount()).toBe(before + 1);
        const pending = reading ? stream.next() : null;
        if (reading) await new Promise((resolve) => setTimeout(resolve, 10));
        aborter.abort();
        expect(liveSubscriptionCount()).toBe(before);
        if (pending !== null) expect(await pending).toEqual({ value: undefined, done: true });
        sub.push(readerEvent(1));
        expect(await stream.next()).toEqual({ value: undefined, done: true });
        expect({ reading, subscriptionEnded: sub.closed }).toEqual({ reading, subscriptionEnded: true });
      } finally {
        registration.unregister();
      }
    }
  });

  test("an end() while the account lookup is pending delivers nothing, even when the account then resolves as provisioned", async () => {
    const sub = drivenSubscription();
    subscribeImpl = () => sub;
    let release!: () => void;
    accountHold = new Promise((resolve) => { release = resolve; });
    const lookupStarted = new Promise<void>((resolve) => { onAccountLookup = resolve; });
    const stream = openStream(signedContext());
    const pending = stream.next();
    sub.push(readerEvent(1));
    await lookupStarted;
    stream.end();
    release();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(sub.closed).toBe(true);
    expect(await stream.next()).toEqual({ value: undefined, done: true });
  });

  test("a table subscription that arrives after end() is ended at once", async () => {
    const sub = drivenSubscription();
    let arrive!: () => void;
    subscribeImpl = () => new Promise((resolve) => { arrive = () => resolve(sub); });
    const stream = openStream(signedContext());
    const pending = stream.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.end();
    arrive();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(sub.closed).toBe(true);
  });

  test("finishing, by refusal or by completion, calls the stream's current end(), so a wrapper installed on end() runs", async () => {
    for (const refuse of [true, false]) {
      agentRows.set(READER, refuse ? { id: READER, status: "deactivated" } : { id: READER, role: "agent" });
      events = [readerEvent(1)];
      const stream = openStream(signedContext());
      const original = stream.end.bind(stream);
      let wrapperCalls = 0;
      stream.end = () => { wrapperCalls++; return original(); };
      const { ids, error } = await drain(stream);
      expect({ ids, refused: error !== null }).toEqual({ ids: refuse ? [] : ["r-1"], refused: refuse });
      expect(wrapperCalls).toBeGreaterThanOrEqual(1);
    }
  });
});
