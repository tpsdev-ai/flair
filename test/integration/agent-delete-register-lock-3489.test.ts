// agent-delete-register-lock-3489.test.ts — flair#3489 slice 3, against a REAL
// Harper: DELETE /Agent/<id> and POST /AgentKeyRegister run under the per-id
// write lock the other Agent writes use.
//
// Each of these checks has a case that fails when it is removed: the lock (both
// orders, and the same cases against an always-free lock build), the DELETE's
// own transaction (the holds before the lock), the absent row after a DELETE,
// the refusal of a DELETE that names no single agent, the hold limit, the
// administrator's priority, and the fence.
//
// Build prerequisite: dist/resources/*.js (`bun run build`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { expectedHarperRoot, linkComponentDependencies } from "../helpers/component-harper-links";
import { MqttClient } from "../helpers/mqtt-client";

const AFTER_READ = "agent-verb-after-read";
const BEFORE_COMMIT = "agent-verb-before-commit";
const DELETE_PRE = "agent-delete-pre";
const PATCH_PRE = "agent-patch-pre";
const ARRIVED = "agent-lock-arrived";
const ADMITTED = "agent-lock-admitted";
const COMMAND_AFTER_READ = "agent-admin-mutation-after-read";
const REGISTER = "agent-key-register";
const REGISTER_COMMIT = "agent-key-register-commit";
const REGISTER_READ_BACK = "agent-key-register-read-back";
/** Longer than the lock's hold limit of 1500 ms. */
const PAST_HOLD_LIMIT_MS = 1_800;
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
/** The version this run tests: this file also runs in the integration shards, which set no version. */
const HARPER_VERSION: string = JSON.parse(readFileSync(join(expectedHarperRoot(), "package.json"), "utf8")).version;

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }
interface Answer { status: number; text: string; }

function mkAgent(prefix: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id: `${prefix}-${randomUUID().slice(0, 8)}`, publicKey: Buffer.from(kp.publicKey).toString("base64url"), secretKey: kp.secretKey };
}

function header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** Test-only resource: the fence, a row stored ahead of the clock, and in-process calls. */
const RESOURCE_SRC = `import { Resource, databases, server, transaction } from "harper";
import { agentContext, internalContext } from "./in-process.js";
import { agentWriteOutcomeUnknown, markAgentWriteOutcomeUnknown } from "./agent-write-lock.js";
export class AgentDeleteHold3489 extends Resource {
  async post(data) {
    const id = String(data.id);
    if (data.op === "mark") { markAgentWriteOutcomeUnknown(id); return { marked: true }; }
    if (data.op === "fenced") return { fenced: agentWriteOutcomeUnknown(id) };
    if (data.op === "ahead") {
      const table = databases.flair.Agent;
      const ahead = { timestamp: Date.now() + 3600000 };
      const row = { ...table.primaryStore.getEntry(id, { uncachedRead: true }).value };
      await transaction(ahead, () => table.put(row, ahead));
      return { stored: true };
    }
    // An in-process DELETE or PATCH: a trusted internal call, the agent named
    // in \`as\`, or (null) a request without credentials.
    const context = data.as === undefined ? internalContext() : data.as === null ? { request: { headers: new Headers() } } : agentContext(String(data.as));
    const Agent = server.resources.get("Agent").Resource;
    let thrown = false;
    const call = data.op === "delete" ? Agent.delete(id, context) : Agent.patch(id, data.data, context);
    const result = await call.catch((error) => { thrown = true; return error; });
    return result instanceof Response ? { refused: result.status, thrown, ...(await result.json()) } : { refused: null, thrown, value: String(result) };
  }
}
`;

/** Acquires nothing and refuses nothing: every caller is admitted at once. */
const FREE_LOCK_SRC = `
import { txnPausePoint } from "./txn-pause-point.js";
export async function withAgentWriteLock(store, id, fn) {
  const arrived = txnPausePoint("agent-lock-arrived");
  if (arrived) await arrived;
  const admitted = txnPausePoint("agent-lock-admitted");
  if (admitted) await admitted;
  return { kind: "done", value: await fn(new AbortController().signal) };
}
export const AGENT_LOCK_ATTEMPTS = 1;
export const AGENT_LOCK_WAIT_MS = 0;
export function agentLockRefusal() { return null; }
export function agentWriteOutcomeUnknown() { return false; }
export function clearAgentWriteOutcomeFence() {}
export function markAgentWriteOutcomeUnknown() {}
`;

/** One Harper of this file's own, with its app copy and its pause directory. */
interface Stand { harper: HarperInstance; appDir: string; pauseDir: string; }

async function start(freeLock: boolean): Promise<Stand> {
  const appDir = mkdtempSync(join(tmpdir(), freeLock ? "flair-3489-delete-free-" : "flair-3489-delete-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(appDir, name), { recursive: true });
  }
  const resources = join(appDir, "dist", "resources");
  if (!existsSync(join(resources, "agent-verb-write.js"))) {
    throw new Error("agent-delete-register-lock-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(resources, "zz-test-agent-delete-hold-3489.js"), RESOURCE_SRC);
  if (freeLock) {
    writeFileSync(join(resources, "agent-write-lock-free.js"), FREE_LOCK_SRC);
    for (const name of ["agent-verb-write.js", "AgentKeyRegister.js", "AgentAdminMutation.js"]) {
      const source = readFileSync(join(resources, name), "utf8");
      const patched = source.replace('from "./agent-write-lock.js"', 'from "./agent-write-lock-free.js"');
      if (patched === source) throw new Error(`the control build did not find the lock import of ${name}`);
      writeFileSync(join(resources, name), patched);
    }
  }
  linkComponentDependencies(appDir);
  const pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-delete-pause-"));
  let harper: HarperInstance | undefined;
  try {
    harper = await startHarper({
      cwd: appDir,
      mqttWebSocket: !freeLock,
      serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
    });
    for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
      const port = Number(url.port);
      if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
    }
    if (harper.external || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
      throw new Error("refusing: not this file's own Harper");
    }
    return { harper, appDir, pauseDir };
  } catch (error) {
    // No Stand is returned, so afterAll cannot clean up. A failed stop is logged; the first error is thrown.
    if (harper) await stopHarper(harper).catch((stopError) => console.error("the stop after a failed start failed", stopError));
    for (const dir of [appDir, pauseDir]) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

let main: Stand;
let free: Stand;

beforeAll(async () => { main = await start(false); }, HARPER_START_BUDGET_MS + 120_000);
beforeAll(async () => { free = await start(true); }, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  for (const stand of [main, free]) {
    if (!stand) continue;
    await stopHarper(stand.harper);
    for (const dir of [stand.appDir, stand.pauseDir]) rmSync(dir, { recursive: true, force: true });
  }
}, 2 * HARPER_STOP_BUDGET_MS);

const adminAuth = (s: Stand): string => `Basic ${Buffer.from(`${s.harper.admin.username}:${s.harper.admin.password}`).toString("base64")}`;

async function send(s: Stand, method: string, path: string, authorization: string | null, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${s.harper.httpURL}${path}`, {
    method,
    headers: { ...(authorization ? { Authorization: authorization } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

async function adminOp(s: Stand, operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(s.harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth(s) },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(operation.operation)} returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return JSON.parse(text);
}

async function seed(s: Stand, agent: { id: string; publicKey: string }, extra: Record<string, unknown> = {}): Promise<void> {
  await adminOp(s, {
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, kind: "agent", role: "agent", admin: false, status: "active",
      runtime: "stored-runtime", publicKey: agent.publicKey, createdAt: "2026-01-02T03:04:05.000Z", ...extra }],
  });
}

async function rowIn(s: Stand, id: string): Promise<any | null> {
  const rows = await adminOp(s, { operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** The audit rows and the events registrations of this id have stored. */
async function records(s: Stand, id: string): Promise<{ audits: number; events: number }> {
  const count = async (sql: string) => (await adminOp(s, { operation: "sql", sql })).length;
  return {
    audits: await count(`SELECT id FROM flair.AgentKeyRegistration WHERE agentId = '${id}'`),
    events: await count(`SELECT id FROM flair.OrgEvent WHERE refId = '${id}' AND kind = 'agent_key_registered'`),
  };
}

const removeAgent = (s: Stand, id: string): Promise<Answer> => send(s, "DELETE", `/Agent/${encodeURIComponent(id)}`, adminAuth(s));
const ownPatch = (s: Stand, agent: TestAgent): Promise<Answer> => send(s, "PATCH", `/Agent/${agent.id}`, header(agent, "PATCH", `/Agent/${agent.id}`), { runtime: "patched-runtime" });
const command = (s: Stand, id: string, body: Record<string, unknown> = { op: "status", status: "deactivated" }): Promise<Answer> => send(s, "POST", "/AgentAdminMutation", adminAuth(s), { ...body, id });
const register = (s: Stand, agent: TestAgent): Promise<Answer> => send(s, "POST", "/AgentKeyRegister", adminAuth(s), { agentId: agent.id, publicKey: agent.publicKey });
const hook = async (s: Stand, body: Record<string, unknown>): Promise<any> => JSON.parse((await send(s, "POST", "/AgentDeleteHold3489", adminAuth(s), body)).text);

const marker = (s: Stand, name: string): string => join(s.pauseDir, name);
const armPoint = (s: Stand, point: string): void => writeFileSync(marker(s, `arm.${point}`), "");
const go = (s: Stand, point: string): void => writeFileSync(marker(s, `go.${point}`), "");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function clearPoints(s: Stand, ...points: string[]): void {
  for (const point of points) for (const m of ["arm", "claimed", "paused", "go", "released"]) rmSync(marker(s, `${m}.${point}`), { force: true });
}

/** The file's text once it is non-empty, or null at the deadline (read only: no stat). */
async function waitFor(path: string, ms: number): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    } catch {
      // Retry read errors until the deadline.
    }
    await sleep(20);
  }
  return null;
}

/** Arm `point`, start `call`, and return its pending answer once it is paused there. */
async function heldAt(s: Stand, point: string, what: string, call: () => Promise<Answer>): Promise<{ answer: Promise<Answer>; end: () => Promise<Answer> }> {
  clearPoints(s, point);
  armPoint(s, point);
  const answer = call();
  if ((await waitFor(marker(s, `paused.${point}`), 20_000)) === null) throw new Error(`fixture: ${what} never paused at ${point}`);
  return {
    answer,
    end: async () => {
      go(s, point);
      if ((await waitFor(marker(s, `released.${point}`), 20_000)) !== "go") throw new Error(`fixture: ${what} was not released at ${point}`);
      return answer;
    },
  };
}

type Writer = "DELETE" | "own PATCH" | "status command" | "registration";
const WRITERS: Record<Writer, (s: Stand, agent: TestAgent) => Promise<Answer>> = {
  "DELETE": (s, agent) => removeAgent(s, agent.id),
  "own PATCH": ownPatch,
  "status command": (s, agent) => command(s, agent.id),
  "registration": register,
};

interface Pair {
  first: Writer;
  /** Where the first writer holds: under the key, or (in the holds below) before it. */
  points: readonly string[];
  second: Writer;
  /** The two answers. */
  statuses: readonly [number, number];
  /** The error of the second writer, or none. */
  error?: string;
  /** The stored fields afterwards; null: the row is absent. */
  stored: Record<string, unknown> | "registered key" | null;
  /** Do the registration's audit row and event exist afterwards? */
  registered?: boolean;
}

/** A row takes a registration only while its key is pending; every other writer's row has its key. */
const pendingFor = (pair: { first: Writer; second: Writer }): boolean => pair.first === "registration" || pair.second === "registration";

/** Both orders of each pair, the first writer holding the key at each named point. */
const PAIRS: readonly Pair[] = [
  { first: "DELETE", points: [AFTER_READ, BEFORE_COMMIT], second: "own PATCH", statuses: [200, 404], stored: null },
  { first: "own PATCH", points: [AFTER_READ, BEFORE_COMMIT], second: "DELETE", statuses: [204, 200], stored: null },
  { first: "DELETE", points: [AFTER_READ, BEFORE_COMMIT], second: "status command", statuses: [200, 404], error: "agent_not_found", stored: null },
  { first: "status command", points: [COMMAND_AFTER_READ], second: "DELETE", statuses: [200, 200], stored: null },
  { first: "DELETE", points: [AFTER_READ, BEFORE_COMMIT], second: "registration", statuses: [200, 404], error: "agent_not_found", stored: null, registered: false },
  { first: "registration", points: [REGISTER, REGISTER_COMMIT, REGISTER_READ_BACK], second: "DELETE", statuses: [200, 200], stored: null, registered: true },
  { first: "registration", points: [REGISTER, REGISTER_COMMIT, REGISTER_READ_BACK], second: "status command", statuses: [200, 200], stored: "registered key", registered: true },
  { first: "status command", points: [COMMAND_AFTER_READ], second: "registration", statuses: [200, 403], error: "agent_inactive", stored: { publicKey: "pending", status: "deactivated" }, registered: false },
];

async function expectAfter(s: Stand, agent: TestAgent, pair: Pair, first: Answer, second: Answer): Promise<void> {
  expect([first.status, second.status], `${first.text.slice(0, 200)} / ${second.text.slice(0, 200)}`).toEqual([...pair.statuses]);
  if (pair.error) expect(JSON.parse(second.text).error).toBe(pair.error);
  const row = await rowIn(s, agent.id);
  if (pair.stored === null) expect(row, "the id is stored after the DELETE").toBeNull();
  else expect(row).toMatchObject(pair.stored === "registered key" ? { publicKey: agent.publicKey, status: "deactivated" } : pair.stored);
  if (pair.registered !== undefined) {
    const n = pair.registered ? 1 : 0;
    expect(await records(s, agent.id)).toEqual({ audits: n, events: n });
  }
}

/** Run one pair: is the second writer admitted while the first one holds, and what does each answer? */
async function runPair(s: Stand, pair: Pair, point: string): Promise<{ agent: TestAgent; admittedDuringHold: boolean; first: Answer; second: Answer }> {
  const agent = mkAgent("dr-pair");
  await seed(s, pendingFor(pair) ? { id: agent.id, publicKey: "pending" } : agent);
  const holder = await heldAt(s, point, `the ${pair.first}`, () => WRITERS[pair.first](s, agent));
  const waiter = await heldAt(s, ARRIVED, `the ${pair.second}`, () => WRITERS[pair.second](s, agent));
  clearPoints(s, ADMITTED);
  armPoint(s, ADMITTED);
  go(s, ARRIVED);
  // Sampled, not watched to the end of the hold.
  const admittedDuringHold = (await waitFor(marker(s, `paused.${ADMITTED}`), 400)) !== null;
  const first = await holder.end();
  if ((await waitFor(marker(s, `paused.${ADMITTED}`), 20_000)) === null) throw new Error(`fixture: the ${pair.second} was never admitted`);
  go(s, ADMITTED);
  return { agent, admittedDuringHold, first, second: await waiter.answer };
}

function expectExcluded(run: { admittedDuringHold: boolean }): void {
  expect(run.admittedDuringHold, "the second writer was admitted during the hold").toBe(false);
}

describe("one id, two writers: the second waits for the first and decides on what it stored", () => {
  for (const pair of PAIRS) {
    for (const point of pair.points) {
      test(`${pair.first} holds at ${point}, ${pair.second} waits`, async () => {
        const run = await runPair(main, pair, point);
        expectExcluded(run);
        await expectAfter(main, run.agent, pair, run.first, run.second);
      }, 60_000);
    }
  }

  test("negative control: against an always-free lock build the second writer of every pair is admitted during the hold", async () => {
    const wrong: string[] = [];
    for (const pair of PAIRS) {
      for (const point of pair.points) {
        try {
          expectExcluded(await runPair(free, pair, point));
          wrong.push(`${pair.first} at ${point}, ${pair.second}: excluded without a lock`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("admitted during the hold")) wrong.push(`${pair.first} at ${point}, ${pair.second}: ${message}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 180_000);
});

describe("a writer held before the key decides on the row the other one stored", () => {
  const HELD: readonly (Pair & { ms: readonly number[] })[] = [
    { first: "DELETE", points: [DELETE_PRE], second: "own PATCH", statuses: [200, 204], stored: null, ms: [0, 11_000] },
    { first: "DELETE", points: [DELETE_PRE], second: "status command", statuses: [200, 200], stored: null, ms: [0, 11_000] },
    { first: "DELETE", points: [DELETE_PRE], second: "registration", statuses: [200, 200], stored: null, registered: true, ms: [0, 11_000] },
    { first: "own PATCH", points: [PATCH_PRE], second: "DELETE", statuses: [404, 200], stored: null, ms: [0, 11_000] },
    { first: "status command", points: [ARRIVED], second: "DELETE", statuses: [404, 200], stored: null, ms: [0] },
    { first: "registration", points: [ARRIVED], second: "DELETE", statuses: [404, 200], stored: null, registered: false, ms: [0, 11_000] },
  ];
  for (const pair of HELD) {
    for (const ms of pair.ms) {
      test(`${pair.first} held ${ms / 1_000} s before the key, ${pair.second} commits meanwhile`, async () => {
        const agent = mkAgent("dr-held");
        await seed(main, pendingFor(pair) ? { id: agent.id, publicKey: "pending" } : agent);
        const holder = await heldAt(main, pair.points[0], `the ${pair.first}`, () => WRITERS[pair.first](main, agent));
        const second = await WRITERS[pair.second](main, agent);
        await sleep(ms);
        await expectAfter(main, agent, pair, await holder.end(), second);
      }, 60_000);
    }
  }
});

describe("a DELETE answers a success only when the id is absent", () => {
  test("a stored row and an absent one answer 200, and the id is absent", async () => {
    const agent = mkAgent("dr-absent");
    await seed(main, agent);
    for (const what of ["stored", "absent"]) {
      expect(await removeAgent(main, agent.id), what).toEqual({ status: 200, text: "true" });
      expect(await rowIn(main, agent.id)).toBeNull();
    }
  }, 30_000);

  test("a row whose id is outside today's rule is removed", async () => {
    const id = `dr,odd/${randomUUID().slice(0, 8)}`;
    await seed(main, { id, publicKey: "pending" });
    expect((await removeAgent(main, id)).status).toBe(200);
    expect(await rowIn(main, id)).toBeNull();
  }, 30_000);

  test("a row another writer stores before the staged DELETE commits stands, and the answer is 409 without a fence", async () => {
    const agent = mkAgent("dr-outside");
    await seed(main, agent);
    const held = await heldAt(main, BEFORE_COMMIT, "the DELETE", () => removeAgent(main, agent.id));
    await adminOp(main, { operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, runtime: "outside-runtime" }] });
    const answer = await held.end();
    expect(answer.status, answer.text.slice(0, 200)).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "stored_row_changed" });
    expect((await rowIn(main, agent.id))?.runtime).toBe("outside-runtime");
    expect(await hook(main, { op: "fenced", id: agent.id })).toEqual({ fenced: false });
  }, 60_000);

  test("a row stored at a version ahead of the clock is not removed, and the answer says so", async () => {
    const agent = mkAgent("dr-ahead");
    await seed(main, agent);
    expect(await hook(main, { op: "ahead", id: agent.id })).toEqual({ stored: true });
    const before = await rowIn(main, agent.id);
    const answer = await removeAgent(main, agent.id);
    expect(answer.status, answer.text.slice(0, 200)).toBe(500);
    expect(JSON.parse(answer.text)).toEqual({ error: "agent_write_not_applied" });
    expect(await hook(main, { op: "delete", id: agent.id })).toEqual({ refused: 500, thrown: true, error: "agent_write_not_applied" });
    expect(await rowIn(main, agent.id)).toEqual(before);
    expect(await hook(main, { op: "fenced", id: agent.id })).toEqual({ fenced: false });
  }, 30_000);

  test("If-Match: a stale precondition removes nothing where Harper checks it, and the DELETE applies where the header is ignored", async () => {
    const agent = mkAgent("dr-if-match");
    await seed(main, agent);
    const answer = await send(main, "DELETE", `/Agent/${agent.id}`, adminAuth(main), undefined, { "If-Match": '"not-the-stored-row"' });
    const checked = HARPER_VERSION !== "5.3.6";
    expect(answer.status, answer.text.slice(0, 200)).toBe(checked ? 412 : 200);
    expect((await rowIn(main, agent.id)) !== null).toBe(checked);
  }, 30_000);
});

describe("a DELETE that names no single agent", () => {
  const ids = async (): Promise<string[]> => (await adminOp(main, {
    operation: "search_by_value", database: "flair", table: "Agent", search_attribute: "id", search_value: "*", get_attributes: ["id"],
  })).map((row: any) => String(row.id)).sort();

  test("DELETE without an id, with a query instead of one, and with a prefix is refused 400 and removes no row", async () => {
    const prefix = `dr-prefix-${randomUUID().slice(0, 8)}`;
    await seed(main, { id: `${prefix}/child`, publicKey: "pending" });
    await seed(main, { id: prefix, publicKey: "pending" });
    const before = await ids();
    for (const path of ["/Agent/", "/Agent/?runtime=stored-runtime", "/Agent?runtime=stored-runtime", `/Agent?id=${prefix}`, `/Agent/?id=${prefix}`, `/Agent/${prefix}/`]) {
      const answer = await send(main, "DELETE", path, adminAuth(main));
      expect(answer.status, `${path}: ${answer.text.slice(0, 200)}`).toBe(400);
      expect(JSON.parse(answer.text).error, path).toBe("agent_delete_requires_id");
      expect(await ids(), path).toEqual(before);
    }
    // Harper refuses this form itself, before the resource's delete.
    expect((await send(main, "DELETE", "/Agent", adminAuth(main))).status).toBe(400);
    expect(await ids()).toEqual(before);
  }, 60_000);

  test("MQTT: an administrator's retained empty publish removes the one agent it names, and is refused when it names none", async () => {
    const [gone, kept] = [mkAgent("dr-mqtt-gone"), mkAgent("dr-mqtt-kept")];
    for (const agent of [gone, kept]) await seed(main, agent);
    const before = await ids();
    const { client } = await MqttClient.open(`${main.harper.httpURL.replace(/^http/, "ws")}/`, adminAuth(main));
    try {
      expect(await client.connect({ clientId: `dr-${randomUUID()}` })).toEqual({ kind: "answered", value: 0 });
      for (const topic of ["Agent/", "Agent/?runtime=stored-runtime", `Agent/${kept.id}/`]) {
        expect(await client.publishRetained(topic, null), topic).toEqual({ kind: "answered", value: 128 });
        expect(await ids(), topic).toEqual(before);
      }
      expect(await client.publishRetained(`Agent/${gone.id}`, null)).toEqual({ kind: "answered", value: 0 });
      expect(await ids()).toEqual(before.filter((id) => id !== gone.id));
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("who may delete", () => {
  test("an agent and a caller without credentials are refused, over HTTP and in process, and a trusted internal call removes the row", async () => {
    const agent = mkAgent("dr-who");
    await seed(main, agent);
    const before = await rowIn(main, agent.id);
    const path = `/Agent/${agent.id}`;
    expect((await send(main, "DELETE", path, header(agent, "DELETE", path))).status).toBe(403);
    expect((await send(main, "DELETE", path, null)).status).toBe(403);
    expect(await hook(main, { op: "delete", id: agent.id, as: agent.id })).toMatchObject({ refused: 403, thrown: true, error: "agent_delete_admin_only" });
    expect(await hook(main, { op: "delete", id: agent.id, as: null })).toMatchObject({ refused: 401, thrown: true });
    expect(await rowIn(main, agent.id)).toEqual(before);
    expect(await hook(main, { op: "delete", id: agent.id })).toEqual({ refused: null, thrown: false, value: "true" });
    expect(await rowIn(main, agent.id)).toBeNull();
  }, 30_000);

  test("an administrator whose role is removed while the DELETE of its own row waits is refused 403, and one whose row is gone is answered 200", async () => {
    for (const gone of [false, true]) {
      const admin = mkAgent("dr-own");
      await seed(main, admin, { role: "admin", admin: true });
      const path = `/Agent/${admin.id}`;
      const held = await heldAt(main, DELETE_PRE, "the DELETE", () => send(main, "DELETE", path, header(admin, "DELETE", path)));
      if (gone) await adminOp(main, { operation: "delete", database: "flair", table: "Agent", ids: [admin.id] });
      else await adminOp(main, { operation: "update", database: "flair", table: "Agent", records: [{ id: admin.id, role: "agent", admin: false }] });
      const answer = await held.end();
      expect(answer.status, answer.text.slice(0, 200)).toBe(gone ? 200 : 403);
      if (!gone) expect(JSON.parse(answer.text).error).toBe("agent_delete_admin_only");
      expect((await rowIn(main, admin.id)) === null).toBe(gone);
    }
  }, 60_000);
});

describe("the hold limit, the priority and the fence", () => {
  test("a DELETE whose hold expires answers 503 agent_busy and removes nothing", async () => {
    for (const point of [AFTER_READ, BEFORE_COMMIT]) {
      const agent = mkAgent("dr-expired");
      await seed(main, agent);
      const before = await rowIn(main, agent.id);
      const held = await heldAt(main, point, "the DELETE", () => removeAgent(main, agent.id));
      await sleep(PAST_HOLD_LIMIT_MS);
      const answer = await held.end();
      expect(answer.status, `${point}: ${answer.text.slice(0, 200)}`).toBe(503);
      expect(JSON.parse(answer.text)).toEqual({ error: "agent_busy" });
      expect(await rowIn(main, agent.id)).toEqual(before);
    }
  }, 60_000);

  test("a registration whose hold expires before its commit answers 409 registration_conflict, stores nothing, and a retry registers", async () => {
    for (const point of [REGISTER, REGISTER_COMMIT]) {
      const agent = mkAgent("dr-reg-expired");
      await seed(main, { id: agent.id, publicKey: "pending" });
      const before = await rowIn(main, agent.id);
      const held = await heldAt(main, point, "the registration", () => register(main, agent));
      await sleep(PAST_HOLD_LIMIT_MS);
      const answer = await held.end();
      expect(answer.status, `${point}: ${answer.text.slice(0, 200)}`).toBe(409);
      expect(JSON.parse(answer.text).error).toBe("registration_conflict");
      expect(await rowIn(main, agent.id)).toEqual(before);
      expect(await records(main, agent.id)).toEqual({ audits: 0, events: 0 });
      expect((await register(main, agent)).status).toBe(200);
      expect(await records(main, agent.id)).toEqual({ audits: 1, events: 1 });
    }
  }, 60_000);

  test("while the lock stays held, a DELETE answers 503 agent_busy, a registration 409 registration_conflict, and nothing changes", async () => {
    const agent = mkAgent("dr-busy");
    await seed(main, { id: agent.id, publicKey: "pending" });
    const before = await rowIn(main, agent.id);
    const held = await heldAt(main, COMMAND_AFTER_READ, "the command", () => command(main, agent.id));
    const [removed, registered] = await Promise.all([removeAgent(main, agent.id), register(main, agent)]);
    expect([removed.status, JSON.parse(removed.text).error]).toEqual([503, "agent_busy"]);
    expect([registered.status, JSON.parse(registered.text).error]).toEqual([409, "registration_conflict"]);
    expect(await rowIn(main, agent.id)).toEqual(before);
    await held.end();
  }, 30_000);

  test("a waiting DELETE or registration makes a non-administrator's PATCH answer agent_busy, and neither gives way to a waiting command", async () => {
    for (const waiter of ["DELETE", "registration"] as const) {
      const agent = mkAgent("dr-priority");
      await seed(main, { id: agent.id, publicKey: "pending" });
      const asAgent = { op: "patch", id: agent.id, as: agent.id, data: { runtime: "agent-runtime" } };
      expect(await hook(main, asAgent), "without a waiting administrator").toMatchObject({ refused: null });
      const waiting = await heldAt(main, ARRIVED, `the ${waiter}`, () => WRITERS[waiter](main, agent));
      expect(await hook(main, asAgent), waiter).toMatchObject({ refused: 503, error: "agent_busy" });
      expect((await waiting.end()).status, waiter).toBe(200);
    }
    for (const writer of ["DELETE", "registration"] as const) {
      const agent = mkAgent("dr-priority");
      await seed(main, { id: agent.id, publicKey: "pending" });
      const waiting = await heldAt(main, ARRIVED, "the command", () => command(main, agent.id));
      const answer = await WRITERS[writer](main, agent);
      expect(answer.status, `${writer}: ${answer.text.slice(0, 200)}`).toBe(200);
      expect((await waiting.end()).status, "the command").toBe(writer === "DELETE" ? 404 : 200);
    }
  }, 60_000);

  test("a fenced id: a DELETE is admitted, a registration is refused until an administrator's recheck", async () => {
    const [removed, agent] = [mkAgent("dr-fence-delete"), mkAgent("dr-fence-register")];
    for (const { id } of [removed, agent]) {
      await seed(main, { id, publicKey: "pending" });
      expect(await hook(main, { op: "mark", id })).toEqual({ marked: true });
    }
    // Only an administrator's DELETE is admitted; a trusted in-process one is not.
    expect(await hook(main, { op: "delete", id: removed.id })).toEqual({ refused: 503, thrown: true, error: "write_outcome_unknown" });
    expect(await rowIn(main, removed.id)).not.toBeNull();
    expect((await removeAgent(main, removed.id)).status).toBe(200);
    expect(await rowIn(main, removed.id)).toBeNull();

    const before = await rowIn(main, agent.id);
    const refused = await register(main, agent);
    expect(refused.status, refused.text.slice(0, 200)).toBe(503);
    expect(JSON.parse(refused.text)).toMatchObject({ error: "write_outcome_unknown", message: expect.stringContaining(`run \`flair principal recheck -- ${agent.id}\` with the options for this instance, then retry`) });
    expect(await rowIn(main, agent.id)).toEqual(before);
    expect(await records(main, agent.id)).toEqual({ audits: 0, events: 0 });
    expect((await command(main, agent.id, { op: "recheck" })).status).toBe(200);
    expect((await register(main, agent)).status).toBe(200);
  }, 30_000);

  test("a registration whose key does not read back answers unconfirmed and marks the id, and a recheck clears the mark", async () => {
    const [agent, other] = [mkAgent("dr-read-back"), mkAgent("dr-read-back-other")];
    await seed(main, { id: agent.id, publicKey: "pending" });
    const held = await heldAt(main, REGISTER_READ_BACK, "the registration", () => register(main, agent));
    await adminOp(main, { operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, publicKey: other.publicKey }] });
    const answer = await held.end();
    expect(answer.status, answer.text.slice(0, 200)).toBe(503);
    expect(JSON.parse(answer.text)).toMatchObject({ error: "registration_unavailable", outcome: "unconfirmed" });
    expect(await hook(main, { op: "fenced", id: agent.id })).toEqual({ fenced: true });
    expect((await command(main, agent.id, { op: "recheck" })).status).toBe(200);
    const again = await register(main, agent);
    expect([again.status, JSON.parse(again.text).error]).toEqual([409, "agent_key_not_pending"]);
  }, 60_000);
});
