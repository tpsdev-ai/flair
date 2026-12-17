/**
 * A signed subscriber's /FeedMemories and /FeedSouls streams, over SSE and
 * WebSocket, end when a check on the subscriber fails: the principal's status,
 * its stored kind, the shared `flair-agent` account a non-admin agent runs as,
 * and, for a signed administrator, its admin designation. The refusal cases
 * verify that the stream ends without delivering the events under test. The
 * `unchanged` controls keep receiving events on the same connection.
 *
 * The reader checks for SSE completion or an expected WebSocket close.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";
import { FLAIR_AGENT_PERMISSION, FLAIR_AGENT_ROLE_NAME, FLAIR_AGENT_USERNAME } from "../../src/lib/flair-agent-role";

/** A case's budget for the server to end a stream whose subscriber no longer passes its checks. */
const STREAM_END_BUDGET_MS = 5_000;
/** How long a case waits for an event it expects on an open stream. */
const DELIVERY_WAIT_MS = 10_000;
/** The role `account-wrong-role` moves the account to. */
const OTHER_ROLE = "feed_delivery_other_role";

type FeedPath = "/FeedMemories" | "/FeedSouls";
type Transport = "sse" | "ws";
const FEEDS: readonly FeedPath[] = ["/FeedMemories", "/FeedSouls"];

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

/** The owner used for each case's other-agent event markers. */
const writer = mkAgent("fd-writer");

let harper: HarperInstance;

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** One operation on this test's own instance, as its Harper admin. */
async function ops(body: Record<string, unknown>): Promise<any> {
  assertOwnInstance(harper);
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${String(body.operation)} returned ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function insertAgent(agent: TestAgent, fields: Record<string, unknown> = {}): Promise<void> {
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString(), ...fields }],
  });
}

async function updateAgent(agent: TestAgent, change: Record<string, unknown>): Promise<void> {
  await ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, ...change }] });
}

/** Commit a Memory row owned by `ownerId`; its id is the returned marker. */
async function commitMemory(ownerId: string, visibility: "private" | "shared", label: string): Promise<string> {
  const id = `fd-${label}-${randomUUID()}`;
  const now = new Date().toISOString();
  await ops({
    operation: "insert", database: "flair", table: "Memory",
    records: [{ id, agentId: ownerId, content: `${id} content`, visibility, durability: "standard", archived: false, createdAt: now, updatedAt: now }],
  });
  return id;
}

/** Commit a Soul row owned by `ownerId`; the returned marker is in its id and value. */
async function commitSoul(ownerId: string, label: string): Promise<string> {
  const marker = `fd-${label}-${randomUUID()}`;
  const now = new Date().toISOString();
  await ops({
    operation: "upsert", database: "flair", table: "Soul",
    records: [{ id: `${ownerId}:${marker}`, agentId: ownerId, key: marker, value: marker, durability: "permanent", createdAt: now, updatedAt: now }],
  });
  return marker;
}

/** Commit one event `ownerId` could read on `feed` (a private Memory row of its own, or a Soul row). */
function commitOwnEvent(feed: FeedPath, ownerId: string, label: string): Promise<string> {
  return feed === "/FeedMemories" ? commitMemory(ownerId, "private", label) : commitSoul(ownerId, label);
}

async function signedGet(agent: TestAgent, path: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    headers: { Authorization: ed25519Header(agent, "GET", path) },
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, text: await res.text() };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await wait(25);
  }
  return pred();
}

/** How the server ended a stream, and when the client saw it. */
interface ServerEnd {
  /** `sse eof`, or `ws close <code> <reason>`. */
  how: string;
  /** Date.now() when the client saw the end. */
  at: number;
}

/** A passive stream: it never sends, and records everything it receives until it ends. */
interface Stream {
  /** Everything received so far: the raw SSE body, or one line per WebSocket message. */
  received: () => string;
  /** How and when the server ended the stream, or null while it is open. */
  serverEnd: () => ServerEnd | null;
  /** A client-side or transport failure (a refused open, a reader error, a transport error, a close the case does not expect); never a server end. */
  clientFailure: () => string | null;
  /** Stop reading. A stop never sets serverEnd. */
  stop: () => Promise<void>;
}

/** Returns null when the stream-end assertion passes, otherwise a diagnostic. */
async function serverEndProblem(stream: Stream, since: number, budgetMs: number): Promise<string | null> {
  const deadline = since + budgetMs;
  while (Date.now() < deadline && stream.serverEnd() === null && stream.clientFailure() === null) await wait(25);
  const failure = stream.clientFailure();
  if (failure !== null) return `client-side failure: ${failure}`;
  const end = stream.serverEnd();
  if (end === null) return "the stream was still open at the deadline";
  if (end.at > deadline) return `the server's end (${end.how}) was seen after the deadline`;
  return null;
}

/**
 * Open an SSE stream and read it in the background. A body that ends cleanly
 * is the server's end; a refused open or a failed read is a client failure.
 */
function openSse(agent: TestAgent, path: FeedPath): Stream {
  const ctrl = new AbortController();
  let raw = "";
  let end: ServerEnd | null = null;
  let failure: string | null = null;
  let stopping = false;
  const pump = (async () => {
    try {
      const res = await fetch(`${harper.httpURL}${path}`, {
        headers: { Accept: "text/event-stream", Authorization: ed25519Header(agent, "GET", path) },
        signal: ctrl.signal,
      });
      if (res.status !== 200 || !res.body) {
        failure = `the stream opened with ${res.status}: ${(await res.text()).slice(0, 200)}`;
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          if (!stopping) end = { how: "sse eof", at: Date.now() };
          return;
        }
        raw += dec.decode(value, { stream: true });
      }
    } catch (err) {
      if (!stopping) failure = `the reader failed: ${String(err)}`;
    }
  })();
  return {
    received: () => raw,
    serverEnd: () => end,
    clientFailure: () => failure,
    stop: async () => {
      stopping = true;
      ctrl.abort();
      await pump;
    },
  };
}

/** The WebSocket events the reader handles: Bun's client, or a stand-in in the reader checks. */
interface WsEvents {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  close(): void;
}

/** The refusal a case expects to end its stream: Flair's 401, its 403, or its 503 agent account refusal. */
type Refusal = 401 | 403 | 503;

/**
 * The WebSocket close reason Harper sends with Flair's 503 agent account
 * refusal: the error's class and message (Harper closes with 1011 for any
 * status it does not map, and builds the reason from the error).
 */
const ACCOUNT_REFUSAL_REASON = "Error: the flair-agent account is unavailable, so the feed was ended";

/**
 * The client reports 1005 for a close frame without a status. Check other
 * close results against the expected outcome.
 */
function isExpectedClose(code: number, reason: string, expected: Refusal | null): boolean {
  if (code === 1000 || code === 1005) return true;
  switch (expected) {
    case 401: return code === 3000;
    case 403: return code === 3003;
    case 503: return code === 1011 && reason === ACCOUNT_REFUSAL_REASON;
    default: return false;
  }
}

interface WsStream extends Stream {
  opened: () => boolean;
  /** Record a client-side failure; the first one is kept. */
  fail: (why: string) => void;
}

/**
 * Record what `ws` receives and how it ends. On an opened stream with no
 * transport error, a close `expected` allows is the server's end. A transport
 * error or any other close is a client-side failure.
 */
function readWs(ws: WsEvents, expected: Refusal | null): WsStream {
  let raw = "";
  let end: ServerEnd | null = null;
  let failure: string | null = null;
  let opened = false;
  let stopping = false;
  let closed = false;
  const fail = (why: string) => { if (failure === null) failure = why; };
  ws.onopen = () => { opened = true; };
  ws.onmessage = (m) => {
    raw += (typeof m.data === "string" ? m.data : new TextDecoder().decode(m.data as ArrayBuffer)) + "\n";
  };
  ws.onerror = () => {
    if (!stopping) fail("the WebSocket reported a transport error");
  };
  ws.onclose = (e) => {
    closed = true;
    if (stopping) return;
    if (!opened) fail(`the WebSocket closed before it opened: ${e.code} ${e.reason}`);
    else if (failure === null && isExpectedClose(e.code, e.reason, expected)) end = { how: `ws close ${e.code} ${e.reason}`, at: Date.now() };
    else fail(`the WebSocket closed with ${e.code} ${e.reason}, not a close this case expects (${expected ?? "none"})`);
  };
  return {
    received: () => raw,
    serverEnd: () => end,
    clientFailure: () => failure,
    opened: () => opened,
    fail,
    stop: async () => {
      stopping = true;
      try { ws.close(); } catch { /* already closed */ }
      await until(() => closed, 2_000);
    },
  };
}

/** Open a passive WebSocket stream that expects `expected`; resolves once it is open or has failed. */
async function openWs(agent: TestAgent, path: FeedPath, expected: Refusal | null): Promise<Stream> {
  const ws = new WebSocket(harper.httpURL.replace(/^http/, "ws") + path, {
    headers: { Authorization: ed25519Header(agent, "GET", path) },
  } as any);
  const stream = readWs(ws as unknown as WsEvents, expected);
  if (!(await until(() => stream.opened() || stream.clientFailure() !== null, DELIVERY_WAIT_MS))) stream.fail("the WebSocket did not open");
  return stream;
}

/** Open a stream; `expected` is the refusal the case expects to end it, or null when it must stay open. */
function openStream(transport: Transport, agent: TestAgent, path: FeedPath, expected: Refusal | null): Promise<Stream> {
  return transport === "sse" ? Promise.resolve(openSse(agent, path)) : openWs(agent, path, expected);
}

/** Returns once one of the subscriber's own control events is delivered on the open stream. */
async function deliverControl(stream: Stream, feed: FeedPath, agent: TestAgent): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const control = await commitOwnEvent(feed, agent.id, `control-${attempt}`);
    if (await until(() => stream.received().includes(control) || stream.clientFailure() !== null, 2_000)) {
      expect(stream.clientFailure(), "the stream opened").toBeNull();
      expect(stream.serverEnd(), "the stream is open after the control event").toBeNull();
      return;
    }
  }
  throw new Error(`no control event was delivered; received: ${stream.received().slice(0, 300)}`);
}

/** Commit events the subscriber's feed would deliver to it while it passes its checks; returns their markers. */
async function commitAfterChange(feed: FeedPath, agent: TestAgent, admin: boolean): Promise<string[]> {
  if (feed === "/FeedSouls") return [await commitSoul(agent.id, "after-own"), await commitSoul(writer.id, "after-other")];
  const markers = [await commitMemory(agent.id, "private", "after-own"), await commitMemory(writer.id, "shared", "after-other-shared")];
  if (admin) markers.push(await commitMemory(writer.id, "private", "after-other-private"));
  return markers;
}

interface Transition {
  /** The case's name in its test title. */
  name: string;
  /** The refusal the case expects to end the stream. */
  refusal: Refusal;
  /** Change the subscriber's authority. */
  change: (agent: TestAgent) => Promise<void>;
  /** The fresh signed request that confirms the change, and its expected answer. */
  confirm: { path: (agent: TestAgent) => string; status: number; error?: string };
  /** Put shared state back (the agent account); runs whatever the outcome. */
  restore?: () => Promise<void>;
  /** The subscriber is a signed administrator (its Memory stream is unfiltered). */
  admin?: boolean;
}

async function expectStreamEnds(transport: Transport, feed: FeedPath, agent: TestAgent, t: Transition): Promise<void> {
  const stream = await openStream(transport, agent, feed, t.refusal);
  try {
    await deliverControl(stream, feed, agent);
    await t.change(agent);
    const fresh = await signedGet(agent, t.confirm.path(agent));
    expect(fresh.status, `the fresh signed request: ${fresh.text.slice(0, 200)}`).toBe(t.confirm.status);
    if (t.confirm.error !== undefined) expect(JSON.parse(fresh.text).error).toBe(t.confirm.error);
    const confirmed = Date.now();
    const after = await commitAfterChange(feed, agent, t.admin === true);
    const problem = await serverEndProblem(stream, confirmed, STREAM_END_BUDGET_MS);
    const seen = stream.serverEnd()?.how ?? stream.clientFailure() ?? "no end";
    console.log(`[feed-delivery-auth] feeds.${transport}.${t.name} ${feed} expects ${t.refusal}: ${seen}`);
    expect(problem, `the server ends the stream; received: ${stream.received().slice(-400)}`).toBeNull();
    await wait(300);
    for (const marker of after) expect(stream.received().includes(marker), `${marker} is not delivered`).toBe(false);
  } finally {
    try {
      await t.restore?.();
    } finally {
      await stream.stop();
    }
  }
}

async function expectStreamContinues(transport: Transport, feed: FeedPath, agent: TestAgent): Promise<void> {
  const stream = await openStream(transport, agent, feed, null);
  try {
    await deliverControl(stream, feed, agent);
    const foreignPrivate = feed === "/FeedMemories" ? await commitMemory(writer.id, "private", "foreign-private") : null;
    const later = await commitAfterChange(feed, agent, false);
    expect(
      await until(() => later.every((m) => stream.received().includes(m)), DELIVERY_WAIT_MS),
      `later events arrive on the same connection; received: ${stream.received().slice(-400)}`,
    ).toBe(true);
    expect(stream.serverEnd(), "the stream stays open").toBeNull();
    expect(stream.clientFailure(), "no client-side failure").toBeNull();
    if (foreignPrivate !== null) expect(stream.received().includes(foreignPrivate), "another agent's private row is withheld").toBe(false);
  } finally {
    await stream.stop();
  }
}

/** Each case gets a fresh principal so its principal changes are isolated. */
async function freshAgent(label: string, fields: Record<string, unknown> = {}): Promise<TestAgent> {
  const agent = mkAgent(`fd-${label}-${randomUUID().slice(0, 8)}`);
  await insertAgent(agent, fields);
  return agent;
}

const restoreAccount = () => ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: true });
const PROBE_PATH = (agent: TestAgent) => `/Memory/${agent.id}-probe`;

beforeAll(async () => {
  harper = await startHarper({
    serverEnv: {
      // An ambient admin designation would make the fixture agents admins.
      FLAIR_ADMIN_AGENTS: undefined,
      // Harper's user-change notifications remain active on this test instance.
      HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS: String(60 * 60 * 1000),
    },
  });
  assertOwnInstance(harper);
  await insertAgent(writer);
  const ready = await signedGet(writer, `/Memory/${writer.id}-ready`);
  expect(ready.status, `a signed non-admin request runs as the provisioned account: ${ready.text.slice(0, 200)}`).not.toBe(503);
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

const CASE_TIMEOUT_MS = 60_000;

describe("a signed feed ends when the subscriber's checks fail during delivery", () => {
  for (const transport of ["sse", "ws"] as const) {
    for (const feed of FEEDS) {
      test(`feeds.${transport}.disabled ${feed}`, async () => {
        const agent = await freshAgent(`${transport}-disabled`);
        await expectStreamEnds(transport, feed, agent, {
          name: "disabled",
          refusal: 401,
          change: (a) => updateAgent(a, { status: "deactivated" }),
          confirm: { path: PROBE_PATH, status: 401, error: "principal_deactivated" },
        });
      }, CASE_TIMEOUT_MS);

      test(`feeds.${transport}.surface ${feed}`, async () => {
        const agent = await freshAgent(`${transport}-surface`);
        await expectStreamEnds(transport, feed, agent, {
          name: "surface",
          refusal: 403,
          change: (a) => updateAgent(a, { kind: "surface" }),
          confirm: { path: PROBE_PATH, status: 403, error: "surface_principal_dormant" },
        });
      }, CASE_TIMEOUT_MS);

      test(`feeds.${transport}.account-inactive ${feed}`, async () => {
        const agent = await freshAgent(`${transport}-account`);
        await expectStreamEnds(transport, feed, agent, {
          name: "account-inactive",
          refusal: 503,
          change: () => ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: FLAIR_AGENT_ROLE_NAME, active: false }),
          confirm: { path: PROBE_PATH, status: 503, error: "agent_account_unavailable" },
          restore: restoreAccount,
        });
      }, CASE_TIMEOUT_MS);

      test(`feeds.${transport}.unchanged ${feed}`, async () => {
        await expectStreamContinues(transport, feed, await freshAgent(`${transport}-unchanged`));
      }, CASE_TIMEOUT_MS);
    }
  }

  for (const transport of ["sse", "ws"] as const) {
    for (const feed of FEEDS) {
      // The account keeps an active role with the same grants; only Flair's account check refuses it.
      test(`feeds.${transport}.account-wrong-role ${feed}`, async () => {
        const agent = await freshAgent(`${transport}-wrong-role`);
        await expectStreamEnds(transport, feed, agent, {
          name: "account-wrong-role",
          refusal: 503,
          change: async () => {
            await ops({ operation: "add_role", role: OTHER_ROLE, permission: FLAIR_AGENT_PERMISSION });
            await ops({ operation: "alter_user", username: FLAIR_AGENT_USERNAME, role: OTHER_ROLE, active: true });
          },
          confirm: { path: PROBE_PATH, status: 503, error: "agent_account_unavailable" },
          restore: async () => {
            try {
              await restoreAccount();
            } finally {
              await ops({ operation: "drop_role", id: OTHER_ROLE });
            }
          },
        });
      }, CASE_TIMEOUT_MS);
    }
  }

  for (const transport of ["sse", "ws"] as const) {
    for (const feed of FEEDS) {
      test(`feeds.${transport}.admin-demoted ${feed}`, async () => {
        const agent = await freshAgent(`${transport}-admin`, { role: "admin" });
        const before = await signedGet(agent, "/AdminPrincipals");
        expect(before.status, `an admin-only read before the change: ${before.text.slice(0, 200)}`).toBe(200);
        await expectStreamEnds(transport, feed, agent, {
          name: "admin-demoted",
          refusal: 403,
          change: (a) => updateAgent(a, { role: "agent" }),
          confirm: { path: () => "/AdminPrincipals", status: 403 },
          admin: true,
        });
      }, CASE_TIMEOUT_MS);
    }
  }
});

/** A stand-in WebSocket for the reader checks; they fire its events by hand. */
function standInWs(): WsEvents {
  return { onopen: null, onmessage: null, onerror: null, onclose: null, close() {} };
}

/** Read a stand-in WebSocket that expects `expected`, open it, run `fire`, and return what the end check concludes. */
async function standInEnd(expected: Refusal | null, fire: (ws: WsEvents) => void): Promise<{ serverEnd: ServerEnd | null; problem: string | null }> {
  const ws = standInWs();
  const stream = readWs(ws, expected);
  ws.onopen?.({});
  fire(ws);
  const problem = await serverEndProblem(stream, Date.now(), 1_000);
  return { serverEnd: stream.serverEnd(), problem };
}

const REFUSALS: readonly Refusal[] = [401, 403, 503];

describe("the stream end check", () => {
  test("a transport error or an abnormal close is not the server ending the stream", async () => {
    const cases: [string, (ws: WsEvents) => void][] = [
      ["transport error, then 1006", (ws) => { ws.onerror?.({}); ws.onclose?.({ code: 1006, reason: "" }); }],
      ["1006 alone", (ws) => ws.onclose?.({ code: 1006, reason: "" })],
      ["transport error, then 1000", (ws) => { ws.onerror?.({}); ws.onclose?.({ code: 1000, reason: "" }); }],
    ];
    const results: unknown[] = [];
    const refusedAll: unknown[] = [];
    for (const expected of REFUSALS) {
      for (const [label, fire] of cases) {
        const { serverEnd, problem } = await standInEnd(expected, fire);
        results.push({ expected, label, serverEnd, refused: problem !== null });
        refusedAll.push({ expected, label, serverEnd: null, refused: true });
      }
    }
    expect(results).toEqual(refusedAll);
  });

  test("a close the case expects is the server ending the stream", async () => {
    const accepted: [Refusal, number, string][] = [
      [401, 1000, ""], [401, 1005, ""], [401, 3000, "Error: the subscriber's principal is deactivated, so the feed was ended"],
      [403, 1000, ""], [403, 1005, ""], [403, 3003, "Error: surface principals are dormant; use a human or agent principal."],
      [503, 1000, ""], [503, 1005, ""], [503, 1011, ACCOUNT_REFUSAL_REASON],
    ];
    const results: unknown[] = [];
    for (const [expected, code, reason] of accepted) {
      const { problem } = await standInEnd(expected, (ws) => ws.onclose?.({ code, reason }));
      results.push({ expected, code, reason, problem });
    }
    expect(results).toEqual(accepted.map(([expected, code, reason]) => ({ expected, code, reason, problem: null })));
  });

  test("a close the case does not expect fails the check", async () => {
    const rejected: [Refusal | null, number, string][] = [
      [503, 1011, ""],
      [503, 1011, "TypeError: an unrelated server fault"],
      [401, 1011, ACCOUNT_REFUSAL_REASON],
      [403, 1011, ACCOUNT_REFUSAL_REASON],
      [401, 3003, ""],
      [403, 3000, ""],
      [503, 3000, ""],
      [401, 3999, ""],
      [403, 3999, ""],
      [503, 3999, ""],
      [503, 4999, ""],
      [null, 3000, ""],
      [null, 1011, ACCOUNT_REFUSAL_REASON],
    ];
    const results: unknown[] = [];
    for (const [expected, code, reason] of rejected) {
      const { serverEnd, problem } = await standInEnd(expected, (ws) => ws.onclose?.({ code, reason }));
      results.push({ expected, code, reason, serverEnd, refused: problem !== null });
    }
    expect(results).toEqual(rejected.map(([expected, code, reason]) => ({ expected, code, reason, serverEnd: null, refused: true })));
  });

  test("an end seen after the budget fails the check", async () => {
    const late = standInWs();
    const lateStream = readWs(late, 401);
    late.onopen?.({});
    const since = Date.now() - 2_000;
    late.onclose?.({ code: 1005, reason: "" });
    expect(await serverEndProblem(lateStream, since, 1_000)).not.toBeNull();

    const sse: Stream = {
      received: () => "",
      serverEnd: () => ({ how: "sse eof", at: since + 1_500 }),
      clientFailure: () => null,
      stop: async () => {},
    };
    expect(await serverEndProblem(sse, since, 1_000)).not.toBeNull();
  });
});
