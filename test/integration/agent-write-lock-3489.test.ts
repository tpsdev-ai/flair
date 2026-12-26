/**
 * agent-write-lock-3489.test.ts — flair#3489 slice 1, real Harper: two
 * `withAgentWriteLock` calls on one Agent id exclude each other through the
 * Agent table's real `primaryStore`, and two different ids do not.
 *
 * A test-only resource is added to a private copy of the built component
 * (same pattern as visibility-backfill-row-without-id-3293): one request starts
 * a holder, waits until it is admitted, then runs a second acquisition on the
 * same or a different id and reports the outcomes. A third acquisition after
 * the holder settles shows the key is free again. Nothing is skipped: a
 * missing admission fails the case.
 *
 * Two Harper versions run via `FLAIR_TEST_HARPER_BIN_DIR` +
 * `FLAIR_TEST_EXPECT_HARPER_VERSION` (the `agent-write-serialization` lane).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";
import { assertProductionAuth, withProductionAuth } from "../helpers/production-auth";

const MODULE_REL = join("dist", "resources", "zz-test-agent-write-lock-3489.js");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

/** The remedy every unknown-outcome refusal from the command resource carries. */
const OUTCOME_REMEDY =
  'inspect the principal\'s state, then send an authenticated POST /AgentAdminMutation {"op":"recheck","id":"<id>"} to the worker that answered';

const RESOURCE_SRC = `import { Resource, databases, transaction } from "harper";
import { writeFileSync } from "node:fs";
import { txnPausePoint } from "./txn-pause-point.js";
import { agentWriteOutcomeUnknown, clearAgentWriteOutcomeFence, markAgentWriteOutcomeUnknown, withAgentWriteLock } from "./agent-write-lock.js";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class AgentWriteLock3489 extends Resource {
  async post(data) {
    if (data.op === "watch-updates") {
      const table = databases.flair.Agent;
      if (!globalThis.__agentUpdateWatch) {
        const original = table.update;
        globalThis.__agentUpdateCount = 0;
        table.update = function (...args) {
          globalThis.__agentUpdateCount += 1;
          return original.apply(this, args);
        };
        globalThis.__agentUpdateWatch = true;
      }
      globalThis.__agentUpdateCount = 0;
      return { watching: true };
    }
    if (data.op === "update-count") return { updates: globalThis.__agentUpdateCount ?? 0 };
    if (data.op === "row-version") {
      const table = databases.flair.Agent;
      const source = typeof table.getEntry === "function" ? table : table.primaryStore;
      const entry = typeof source?.getEntry === "function" ? source.getEntry(String(data.id), { uncachedRead: true }) : undefined;
      return { version: entry === undefined ? null : entry.version };
    }
    if (data.op === "older-update") {
      // The operations API's own update sequence: one transaction, a read, then
      // a patch. Held before it commits.
      const context = {};
      await transaction(context, async () => {
        await databases.flair.Agent.get(String(data.id), context);
        await databases.flair.Agent.patch({ id: String(data.id), name: "older-write" }, context);
        const held = txnPausePoint("agent-test-older-update");
        if (held) await held;
      });
      return { updated: true };
    }
    if (data.op === "fence") return { fenced: agentWriteOutcomeUnknown(String(data.id)) };
    if (data.op === "mark") { markAgentWriteOutcomeUnknown(String(data.id)); return { marked: true }; }
    if (data.op === "clear") { clearAgentWriteOutcomeFence(String(data.id)); return { cleared: true }; }
    if (data.info) return { main: process.argv[1] };
    const store = databases.flair.Agent.primaryStore;
    if (Array.isArray(data.probe)) {
      const probe = [];
      for (const id of data.probe) {
        probe.push((await withAgentWriteLock(store, id, async () => String(id), { attempts: 3, waitMs: 5 })).kind);
      }
      return { probe };
    }
    if (data.op === "hold") {
      const outcome = await withAgentWriteLock(store, String(data.id), async () => {
        writeFileSync(String(data.marker), "admitted");
        await sleep(Number(data.holdMs ?? 300));
        return "released";
      }, { attempts: 400, waitMs: 5 });
      return { outcome: outcome.kind };
    }
    const a = String(data.a);
    const b = String(data.b ?? data.a);
    let aRunning = false;
    let aAdmitted = false;
    let bRan = false;
    const first = withAgentWriteLock(store, a, async () => {
      aRunning = true;
      aAdmitted = true;
      await sleep(Number(data.holdMs ?? 150));
      aRunning = false;
      return "a";
    }, { attempts: 40, waitMs: 5 });
    const deadline = Date.now() + 5000;
    while (!aAdmitted && Date.now() < deadline) await sleep(1);
    if (!aAdmitted) return { error: "holder never admitted" };
    const second = await withAgentWriteLock(store, b, async () => {
      bRan = true;
      return "b";
    }, { attempts: 3, waitMs: 5 });
    const aStillRunning = aRunning;
    const firstOutcome = await first;
    const after = await withAgentWriteLock(store, b, async () => "c", { attempts: 3, waitMs: 5 });
    return { first: firstOutcome.kind, second: second.kind, bRan, aStillRunning, after: after.kind };
  }
}
`;

/** A test-only build of the lock module: acquisition always succeeds, so a
 *  second writer enters during the first's hold. It still runs the lane's pause
 *  markers; everything else is inert. */
const FREE_LOCK_SRC = `
import { txnPausePoint } from "./txn-pause-point.js";
export async function withAgentWriteLock(store, id, fn) {
  const controller = new AbortController();
  const arrived = txnPausePoint("agent-lock-arrived");
  if (arrived) await arrived;
  const admitted = txnPausePoint("agent-lock-admitted");
  if (admitted) await admitted;
  const value = await fn(controller.signal);
  return { kind: "done", value };
}
export const AGENT_LOCK_ATTEMPTS = 1;
export const AGENT_LOCK_WAIT_MS = 0;
export function agentLockRefusal() { return null; }
export function agentWriteOutcomeUnknown() { return false; }
export function clearAgentWriteOutcomeFence() {}
export function markAgentWriteOutcomeUnknown() {}
`;

/** The fault build's pause point between an owned callback's return and its commit. */
const BEFORE_OWNED_COMMIT = "agent-test-before-owned-commit";

/** A test-only build whose owned transaction can be held once its callback
 *  returned and before it commits, and can reject its result once, after the
 *  real transaction has committed the write. */
const REJECT_SETTLEMENT_SRC = `
import { withOwnedTransaction as real } from "./request-transaction.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { existsSync, rmSync } from "node:fs";
export * from "./request-transaction.js";
// Armed per case by a marker file: the case that arms it gets its result
// rejected once, after the transaction applied.
export async function withOwnedTransaction(ctx, fn) {
  const out = await real(ctx, async (c) => {
    const result = await fn(c);
    const held = txnPausePoint("${BEFORE_OWNED_COMMIT}");
    if (held) await held;
    return result;
  });
  const marker = process.env.FLAIR_TEST_REJECT_SETTLEMENT_FILE;
  if (marker && existsSync(marker)) {
    rmSync(marker, { force: true });
    throw new Error("test: the owned transaction settled and its result was rejected");
  }
  return out;
}
`;

/**
 * A private copy of the built component. With `freeLock`, the built
 * AgentAdminMutation imports a test-only lock module that acquires nothing and
 * answers no refusals — acquisition always succeeds and the fence reads clear
 * (the negative-control build). That module also replaces the fence and
 * refusal behaviour, so a case run against it proves the exclusion oracle can
 * fail, nothing about refusal bodies. With `rejectSettlement`, the resource
 * imports a wrapper that runs the real owned transaction and then rejects its
 * result when the case's marker file is present.
 */
function buildApp(mode: "normal" | "freeLock" | "rejectSettlement" = "normal"): string {
  const dir = mkdtempSync(join(tmpdir(), mode === "freeLock" ? "flair-3489-2a-free-" : mode === "rejectSettlement" ? "flair-3489-2a-reject-" : "flair-3489-agent-write-lock-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, "dist", "resources", "agent-write-lock.js"))) {
    throw new Error("agent-write-lock-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(dir, MODULE_REL), RESOURCE_SRC);
  if (mode === "freeLock") {
    const target = join(dir, "dist", "resources", "AgentAdminMutation.js");
    const source = readFileSync(target, "utf8");
    const patched = source.replace('from "./agent-write-lock.js"', 'from "./agent-write-lock-free.js"');
    if (patched === source) throw new Error("the control build did not find the resource's lock import");
    writeFileSync(target, patched);
    writeFileSync(join(dir, "dist", "resources", "agent-write-lock-free.js"), FREE_LOCK_SRC);
  }
  if (mode === "rejectSettlement") {
    const target = join(dir, "dist", "resources", "AgentAdminMutation.js");
    const source = readFileSync(target, "utf8");
    const patched = source.replace('from "./request-transaction.js"', 'from "./request-transaction-reject.js"');
    if (patched === source) throw new Error("the fault build did not find the resource's transaction import");
    writeFileSync(target, patched);
    writeFileSync(join(dir, "dist", "resources", "request-transaction-reject.js"), REJECT_SETTLEMENT_SRC);
  }
  linkComponentDependencies(dir);
  return dir;
}

/** The file's text once it is non-empty, or null at the deadline (read only: no stat). */
async function waitForText(path: string, ms: number): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    } catch {
      // Retry read errors until the deadline.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

/** The harper package this lane runs, and the component's own dependency links. */
import { expectedHarperRoot, linkComponentDependencies } from "../helpers/component-harper-links";

let harper: HarperInstance | undefined;
let appDir: string;
let prodHarper: HarperInstance | undefined;
let prodAppDir: string | undefined;
let freeHarper: HarperInstance | undefined;
let freeAppDir: string | undefined;
let rejectHarper: HarperInstance | undefined;
let rejectAppDir: string | undefined;
let pauseDir: string;
let freePauseDir: string;
let rejectPauseDir: string;
let checkoutHarperReal: string;
/** A numeric-looking id: registration and the helper both key it as the string. */
const REGISTER_ID = "34890001";

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

/** The running instance, or a hard failure when a hook did not start it. */
function main(): HarperInstance {
  if (!harper) throw new Error("the main instance is not running");
  return harper;
}

/** The admin Basic header of one instance. */
function adminAuthOf(h: HarperInstance): string {
  return `Basic ${Buffer.from(`${h.admin.username}:${h.admin.password}`).toString("base64")}`;
}

/**
 * `fetch` on a new connection. Harper closes a connection that was idle for 31 s, and a request sent on it at
 * that moment is reset. An instance here can be idle that long after its start, whose requests leave a pooled
 * connection. `keepalive: false` does not use one; a `Connection: close` header still would.
 */
function send(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, keepalive: false });
}

/** One operations-API write/read against one instance. */
async function opsAt(h: HarperInstance, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await send(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** One raw POST against the main instance, keeping the status and text. */
async function post(url: string, body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const res = await send(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

/** One POST of the test-only lock resource against one instance. */
async function testResourceAt(h: HarperInstance, body: Record<string, unknown>): Promise<any> {
  const res = await send(`${h.httpURL}/AgentWriteLock3489`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

/** Seed one Agent row through the operations API (the raw table, no lock). */
async function seedAgentAt(h: HarperInstance, id: string, fields: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const required = { name: id, publicKey: "pending", createdAt: now, updatedAt: now };
  const result = await opsAt(h, { operation: "upsert", database: "flair", table: "Agent", records: [{ ...required, id, ...fields }] });
  if (result.status >= 300) throw new Error(`seed ${id} failed: ${result.status} ${JSON.stringify(result.body)}`);
}

/** One POST of the administrator command resource against one instance. */
async function mutateAt(h: HarperInstance, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await send(`${h.httpURL}/AgentAdminMutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * Every stored row of one id on one instance, read through the operations API.
 * An HTTP status of 300 or above throws. The rows must be an array, given
 * directly or as `body.results`, or it throws. Individual rows are not checked.
 */
async function storedAgentRows(h: HarperInstance, id: string): Promise<any[]> {
  const result = await opsAt(h, {
    operation: "search_by_value", database: "flair", table: "Agent",
    search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  if (result.status >= 300) throw new Error(`the Agent lookup for ${id} answered ${result.status}`);
  const rows = Array.isArray(result.body) ? result.body : result.body?.results;
  if (!Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} was not a row array`);
  return rows;
}

/** The stored row of one instance, read through the operations API. */
async function storedAgentAt(h: HarperInstance, id: string): Promise<any> {
  return (await storedAgentRows(h, id))[0];
}

/** The admin Basic header for this file's main instance. */
function adminAuth(): string {
  return adminAuthOf(main());
}

/** One operations-API write/read against the main instance. */
async function ops(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  return opsAt(main(), body);
}

/** Seed one Agent row on the main instance. */
async function seedAgent(id: string, fields: Record<string, unknown>): Promise<void> {
  return seedAgentAt(main(), id, fields);
}

/** One POST of the administrator command resource on the main instance. */
async function mutate(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  return mutateAt(main(), body);
}

/** The stored row on the main instance. */
async function storedAgent(id: string): Promise<any> {
  return storedAgentAt(main(), id);
}

/** One POST of the test-only lock resource on the main instance. */
async function run(body: Record<string, unknown>): Promise<any> {
  return testResourceAt(main(), body);
}

beforeAll(async () => {
  checkoutHarperReal = realpathSync(resolve("node_modules", "harper"));
  appDir = buildApp();
  freeAppDir = buildApp("freeLock");
  rejectAppDir = buildApp("rejectSettlement");
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2a-pause-"));
  freePauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2a-free-pause-"));
  rejectPauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2a-reject-pause-"));
  harper = await startHarper({
    cwd: appDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  assertOwnInstance(harper);
  prodAppDir = buildApp();
  prodHarper = await startHarper({
    cwd: prodAppDir,
    serverEnv: withProductionAuth({ FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir }),
  });
  assertOwnInstance(prodHarper);
  await assertProductionAuth(prodHarper);
  freeHarper = await startHarper({
    cwd: freeAppDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: freePauseDir },
  });
  assertOwnInstance(freeHarper);
  rejectHarper = await startHarper({
    cwd: rejectAppDir,
    serverEnv: {
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: rejectPauseDir,
      FLAIR_TEST_REJECT_SETTLEMENT_FILE: join(rejectPauseDir, "reject-settlement"),
    },
  });
  assertOwnInstance(rejectHarper);
}, HARPER_START_BUDGET_MS * 4 + 240_000);

afterAll(async () => {
  const failures: unknown[] = [];
  // Each stop is attempted even when another fails; the stops run concurrently
  // so their stop deadlines cannot add up, and every error is reported together
  // below.
  const stopped = await Promise.allSettled(
    [freeHarper, prodHarper, rejectHarper, harper]
      .filter((instance): instance is HarperInstance => instance !== undefined)
      .map((instance) => stopHarper(instance)),
  );
  for (const result of stopped) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  // stopHarper does not own these directories. Remove them whether or not a
  // stop rejected, one try per directory.
  for (const [dir, maxRetries] of [
    [appDir, 4],
    [freeAppDir, 4],
    [prodAppDir, 4],
    [rejectAppDir, 4],
    [pauseDir, 0],
    [freePauseDir, 0],
    [rejectPauseDir, 0],
  ] as const) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "fixture teardown failed");
}, HARPER_STOP_BUDGET_MS * 2);

/** Poll for a marker file. */
async function waitFor(path: string, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("flair#3489 slice 1 — the Agent write lock on the real primaryStore", () => {
  test("two calls on the same id exclude each other", async () => {
    const result = await run({ a: "agent-a", b: "agent-a", holdMs: 150 });
    expect(result.error).toBeUndefined();
    expect(result.first).toBe("done");
    expect(result.second).toBe("busy");
    expect(result.bRan).toBe(false);
    expect(result.aStillRunning).toBe(true);
    expect(result.after).toBe("done");
  }, 60_000);

  test("two different ids do not exclude each other", async () => {
    const result = await run({ a: "agent-a", b: "agent-b", holdMs: 150 });
    expect(result.error).toBeUndefined();
    expect(result.first).toBe("done");
    expect(result.second).toBe("done");
    expect(result.bRan).toBe(true);
    expect(result.aStillRunning).toBe(true);
    expect(result.after).toBe("done");
  }, 60_000);

  test("a grant waits for a held id before it creates the row", async () => {
    const id = "agent-2ci-grant-wait";
    const marker = join(pauseDir, `hold-${id}`);
    const holding = run({ op: "hold", id, marker, holdMs: 1000 });
    expect(await waitForText(marker, 5000)).not.toBeNull();
    const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");

    const started = Date.now();
    const inserted = await mutate({ op: "insertAgent", id, mode: "mcpClient", publicKey });
    const elapsed = Date.now() - started;
    expect((await holding).outcome).toBe("done");
    expect(inserted.status, JSON.stringify(inserted.body)).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(await storedAgentRows(main(), id)).toHaveLength(1);
    await ops({ operation: "delete", database: "flair", table: "Agent", ids: [id] });
  }, 60_000);

  test("a row promoted before the rollback is not deleted by the insert's version", async () => {
    const id = "agent-2ci-promoted-rollback";
    const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
    const inserted = await mutate({ op: "insertAgent", id, mode: "mcpClient", publicKey });
    expect(inserted.status, JSON.stringify(inserted.body)).toBe(200);
    const version = String(inserted.body.version);

    const promoted = await mutate({ op: "promote", id, defaultTrustTier: "endorsed" });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    const removal = await mutate({ op: "remove", id, expectedVersion: version, expectedPublicKey: publicKey });
    expect(removal.status).toBe(409);
    expect(removal.body?.error).toBe("stored_row_changed");
    expect(await storedAgentRows(main(), id)).toHaveLength(1);
    await ops({ operation: "delete", database: "flair", table: "Agent", ids: [id] });
  }, 60_000);
});

describe("flair#3489 slice 2a — status, promotion and recheck on the real resource", () => {
  test("a registration held at its transaction pause point excludes the helper on its id and not on another", async () => {
    const point = "agent-key-register";
    writeFileSync(join(pauseDir, `arm.${point}`), "");
    const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
    // The seed leaves the row's `publicKey` at the `pending` sentinel; registration
    // replaces it with the submitted key and refuses an already-registered one.
    await seedAgent(REGISTER_ID, { kind: "agent", status: "active" });
    // The registration body carries the id as a JSON number; it keys the lock as the string.
    const registration = post(`${main().httpURL}/AgentKeyRegister`, { agentId: Number(REGISTER_ID), publicKey });
    let released = false;
    try {
      const outcome = await Promise.race([
        waitForText(join(pauseDir, `paused.${point}`), 20_000).then((text) => (text === null ? "no pause marker" : "paused")),
        registration.then((r) => `registration answered ${r.status} ${r.text.slice(0, 200)}`),
      ]);
      expect(outcome, `registration did not reach its pause point: ${outcome}`).toBe("paused");
      const during = await run({ probe: [Number(REGISTER_ID), REGISTER_ID, "34890002"] });
      expect(during.probe).toEqual(["busy", "busy", "done"]);
      writeFileSync(join(pauseDir, `go.${point}`), "");
      released = true;
      const { status, text } = await registration;
      expect(status, text.slice(0, 300)).toBe(200);
      expect(await waitForText(join(pauseDir, `released.${point}`), 5_000)).toBe("go");
      const after = await run({ probe: [REGISTER_ID, Number(REGISTER_ID)] });
      expect(after.probe).toEqual(["done", "done"]);
    } finally {
      if (!released) writeFileSync(join(pauseDir, `go.${point}`), "");
    }
  }, 60_000);

  test("the component runs this lane's harper through its own link; the checkout's harper is unchanged", async () => {
    const expected = expectedHarperRoot();
    expect(realpathSync(join(appDir, "node_modules", "harper"))).toBe(expected);
    const { main: mainPath } = await run({ info: true });
    expect(realpathSync(mainPath).startsWith(expected + "/")).toBe(true);
    expect(realpathSync(resolve("node_modules", "harper"))).toBe(checkoutHarperReal);
  }, 60_000);

  test("status deactivates the row and returns the committed fields", async () => {
    await seedAgent("agent-s2a-status", { kind: "agent", status: "active" });
    const result = await mutate({ op: "status", id: "agent-s2a-status", status: "deactivated" });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.op).toBe("status");
    expect(result.body.update_hashes).toEqual(["agent-s2a-status"]);
    expect(result.body.skipped_hashes).toEqual([]);
    expect(result.body.stored.id).toBe("agent-s2a-status");
    expect(result.body.stored.status).toBe("deactivated");
    const stored = await storedAgent("agent-s2a-status");
    expect(result.body.stored.updatedAt, "the returned timestamp is the stored one").toBe(stored.updatedAt);
    expect(stored.status).toBe("deactivated");
  }, 60_000);

  test("promotion stores the requested tier", async () => {
    await seedAgent("agent-s2a-promote", { kind: "agent", status: "active" });
    const result = await mutate({ op: "promote", id: "agent-s2a-promote", defaultTrustTier: "endorsed" });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.stored.defaultTrustTier).toBe("endorsed");
    expect((await storedAgent("agent-s2a-promote")).defaultTrustTier).toBe("endorsed");
  }, 60_000);

  test("promotion of a surface principal is refused and writes nothing", async () => {
    await seedAgent("agent-s2a-surface", { kind: "surface", status: "active" });
    const before = await storedAgent("agent-s2a-surface");
    const result = await mutate({ op: "promote", id: "agent-s2a-surface", defaultTrustTier: "endorsed" });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "surface_principal_dormant" });
    expect(await storedAgent("agent-s2a-surface"), "the whole surface row is unchanged").toEqual(before);
  }, 60_000);

  test("status deactivates a row whatever its stored kind is", async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly kind: string }> = [
      { label: "surface", kind: "surface" },
      { label: "unrecognized", kind: "unrecognized-kind" },
    ];
    for (const kase of cases) {
      const id = `agent-s2a-status-kind-${kase.label}`;
      await seedAgent(id, { kind: kase.kind, status: "active" });
      const result = await mutate({ op: "status", id, status: "deactivated" });
      expect(result.status, `${kase.label}: ${JSON.stringify(result.body)}`).toBe(200);
      const stored = await storedAgent(id);
      expect(stored.status, `${kase.label}: the persisted status`).toBe("deactivated");
      expect(stored.kind, `${kase.label}: the stored kind is unchanged`).toBe(kase.kind);
      expect((await run({ op: "fence", id })).fenced, `${kase.label}: the fence is clear`).toBe(false);
    }
  }, 90_000);

  test("a nonexistent Agent row is agent_not_found, a numeric id is invalid and an omitted id is a command error", async () => {
    const missing = await mutate({ op: "recheck", id: "agent-s2a-absent" });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "agent_not_found" });
    const numeric = await mutate({ op: "recheck", id: 123 });
    expect(numeric.status).toBe(400);
    expect(numeric.body).toEqual({ error: "invalid_agent_id" });
    const omitted = await mutate({ op: "recheck" });
    expect(omitted.status, "an omitted id is a command error, not an absent row").toBe(400);
    expect(omitted.body).toEqual({ error: "invalid_agent_id" });
  }, 60_000);

  test("an unconfirmed committed write fences the id until recheck clears it", async () => {
    const point = "agent-admin-mutation-settled";
    for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
    await seedAgent("agent-s2a-fence", { kind: "agent", status: "active" });
    writeFileSync(join(pauseDir, `arm.${point}`), "");
    const held = mutate({ op: "status", id: "agent-s2a-fence", status: "deactivated" });
    const paused = await waitFor(join(pauseDir, `paused.${point}`), 20_000);
    // Commit a competing change after this attempt's own write settled.
    await ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: "agent-s2a-fence", updatedAt: "2000-01-01T00:00:00.000Z" }] });
    writeFileSync(join(pauseDir, `go.${point}`), "");
    const response = await held;
    expect(paused, "the command was not paused after settlement").toBe(true);
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(OUTCOME_REMEDY);

    const refused = await mutate({ op: "promote", id: "agent-s2a-fence", defaultTrustTier: "endorsed" });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe("write_outcome_unknown");
    expect(refused.body.remedy, "the refusal carries the same available remedy").toBe(OUTCOME_REMEDY);

    const statusWhileFenced = await mutate({ op: "status", id: "agent-s2a-fence", status: "active" });
    expect(statusWhileFenced.status, JSON.stringify(statusWhileFenced.body)).toBe(200);
    expect((await run({ op: "fence", id: "agent-s2a-fence" })).fenced, "a status write leaves the fence set").toBe(true);

    const cleared = await mutate({ op: "recheck", id: "agent-s2a-fence" });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.fence_cleared).toBe(true);

    const promoted = await mutate({ op: "promote", id: "agent-s2a-fence", defaultTrustTier: "endorsed" });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.stored.defaultTrustTier).toBe("endorsed");
  }, 90_000);
});

describe("flair#3489 slice 2a — admission under the production authentication block", () => {
  /** The instance running the production authentication block. */
  function prod(): HarperInstance {
    if (!prodHarper) throw new Error("the production-auth instance is not running");
    return prodHarper;
  }

  /** One JSON POST with the given headers plus Content-Type (no default credential). */
  async function postWith(headers: Record<string, string>, body: unknown): Promise<{ status: number; body: any }> {
    const res = await send(`${prod().httpURL}/AgentAdminMutation`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  test("a credential-less request is refused 401 and leaves its stored status unchanged", async () => {
    await seedAgentAt(prod(), "agent-s2a-anon", { kind: "agent", status: "active" });
    const response = await postWith({}, { op: "status", id: "agent-s2a-anon", status: "deactivated" });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "authentication required" });
    expect((await storedAgentAt(prod(), "agent-s2a-anon")).status).toBe("active");
  }, 60_000);

  test("unauthenticated commands leave the target absent", async () => {
    const id = "agent-create-anon";
    for (const command of [
      { op: "prepare", for: "agentAdd" },
      { op: "insertAgent", mode: "ordinary", publicKey: "A".repeat(43) },
      { op: "addPrincipal", kind: "human", name: id, admin: false, runtime: null,
        defaultTrustTier: "unverified", publicKey: "A".repeat(43) },
      { op: "prepare", for: "rotateKey" },
      { op: "rotateKey", expectedVersion: "1", publicKey: "A".repeat(43) },
    ]) {
      expect(await postWith({}, { ...command, id })).toEqual({ status: 401, body: { error: "authentication required" } });
      expect(await storedAgentRows(prod(), id)).toEqual([]);
    }
  }, 60_000);

  test("a Bearer token is refused 401", async () => {
    const response = await postWith({ Authorization: "Bearer not-a-flair-token" }, { op: "recheck", id: "agent-s2a-anon" });
    expect(response.status).toBe(401);
    expect(typeof response.body?.error).toBe("string");
  }, 60_000);

  test("an addressed POST and a non-object body are refused 400", async () => {
    const res = await send(`${prod().httpURL}/AgentAdminMutation/agent-s2a-anon`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ op: "status", id: "agent-s2a-anon", status: "deactivated" }),
      signal: AbortSignal.timeout(20_000),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_agent_command" });
    const array = await postWith({ Authorization: adminAuth() }, [{ op: "status" }]);
    expect(array.status).toBe(400);
    expect(array.body).toEqual({ error: "invalid_agent_command" });
    const badOp = await postWith({ Authorization: adminAuth() }, { op: "delete", id: "agent-s2a-anon" });
    expect(badOp.status).toBe(400);
    const badStatus = await postWith({ Authorization: adminAuth() }, { op: "status", id: "agent-s2a-anon", status: "pending" });
    expect(badStatus.status).toBe(400);
    const badTier = await postWith({ Authorization: adminAuth() }, { op: "promote", id: "agent-s2a-anon", defaultTrustTier: "trusted" });
    expect(badTier.status).toBe(400);
    const rotateMissingKey = await postWith({ Authorization: adminAuth() }, { op: "rotateKey", id: "agent-s2a-anon", expectedVersion: "1" });
    expect(rotateMissingKey.status).toBe(400);
    expect(rotateMissingKey.body).toEqual({ error: "invalid_agent_command" });
    const rotateBadId = await postWith(
      { Authorization: adminAuth() },
      { op: "rotateKey", id: "bad id", expectedVersion: "1", publicKey: "A".repeat(43) },
    );
    expect(rotateBadId.status).toBe(400);
    expect(rotateBadId.body).toEqual({ error: "invalid_agent_id" });
    const prepareBadPurpose = await postWith({ Authorization: adminAuth() }, { op: "prepare", id: "agent-s2a-anon", for: "notAPurpose" });
    expect(prepareBadPurpose.status).toBe(400);
    expect(prepareBadPurpose.body).toEqual({ error: "invalid_agent_command" });
  }, 60_000);

  test("a deactivated administrator's own Basic credential cannot re-enable it", async () => {
    const username = prod().admin.username;
    await seedAgentAt(prod(), username, { kind: "human", role: "admin", status: "deactivated" });
    const response = await postWith({ Authorization: adminAuthOf(prod()) }, { op: "status", id: username, status: "active" });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "authentication required" });
    expect((await storedAgentAt(prod(), username)).status, "the deactivated administrator was not re-enabled").toBe("deactivated");
  }, 60_000);
});

describe("flair#3489 slice 2a — a competing change at each precommit confirmation", () => {
  test("a row deleted after the basis read and before the first confirmation answers 409 and is not recreated", async () => {
    const point = "agent-admin-mutation-after-read";
    for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
    await seedAgent("agent-s2a-delete", { kind: "agent", status: "active" });
    expect((await run({ op: "watch-updates" })).watching).toBe(true);
    writeFileSync(join(pauseDir, `arm.${point}`), "");
    const held = mutate({ op: "status", id: "agent-s2a-delete", status: "deactivated" });
    try {
      expect(await waitFor(join(pauseDir, `paused.${point}`), 20_000), "the command never paused after its basis read").toBe(true);
      await ops({ operation: "delete", database: "flair", table: "Agent", ids: ["agent-s2a-delete"] });
    } finally {
      writeFileSync(join(pauseDir, `go.${point}`), "");
    }
    const response = await held;
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("stored_row_changed");
    expect((await run({ op: "update-count" })).updates, "the deleted id was never staged").toBe(0);
    const rows = await storedAgentRows(main(), "agent-s2a-delete");
    expect(rows, "the deleted row was not recreated").toEqual([]);
  }, 90_000);

  test("an unrelated field changed after staging answers 409, keeps the change and rolls back the staged field", async () => {
    const point = "agent-admin-mutation-after-stage";
    for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
    await seedAgent("agent-s2a-conflict", { kind: "agent", status: "active", name: "before" });
    writeFileSync(join(pauseDir, `arm.${point}`), "");
    const held = mutate({ op: "status", id: "agent-s2a-conflict", status: "deactivated" });
    try {
      expect(await waitFor(join(pauseDir, `paused.${point}`), 20_000), "the command never paused after staging").toBe(true);
      await ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: "agent-s2a-conflict", name: "after" }] });
    } finally {
      writeFileSync(join(pauseDir, `go.${point}`), "");
    }
    const response = await held;
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("stored_row_changed");
    const stored = await storedAgent("agent-s2a-conflict");
    expect(stored.name, "the competing change is preserved").toBe("after");
    expect(stored.status, "the staged status was rolled back").toBe("active");
  }, 90_000);
});

// ---- exclusion matrix, spec 2.5 -------------------------------------------

type Stage = "after-read" | "before-commit" | "before-verify";

/** The pause point each stage holds A at (the last is the pre-verification pause). */
const STAGE_POINT: Record<Stage, string> = {
  "after-read": "agent-admin-mutation-after-read",
  "before-commit": "agent-admin-mutation-before-commit",
  "before-verify": "agent-admin-mutation-settled",
};
const LOCK_ARRIVED = "agent-lock-arrived";
const LOCK_ADMITTED = "agent-lock-admitted";
/**
 * How long the matrix polls for B's admission marker, starting after it reads
 * B's arrival-release marker. A B admitted only after this window is not
 * observed as admitted during the hold.
 */
const ADMISSION_WINDOW_MS = 800;

type CaseCommand =
  | { readonly op: "status"; readonly status: "active" | "deactivated" }
  | { readonly op: "promote"; readonly defaultTrustTier: "endorsed" | "corroborated" };

interface CaseSpec {
  readonly key: string;
  readonly a: CaseCommand;
  readonly b: CaseCommand;
  readonly stage: Stage;
  readonly seed: Record<string, unknown>;
}

interface ExclusionObservation {
  readonly aPaused: boolean;
  readonly aPauseMarker: string;
  readonly bArrived: boolean;
  readonly bArrivalMarker: string;
  readonly bArrivalRelease: string;
  readonly bAdmittedDuringHold: boolean;
  readonly aRelease: string;
  readonly a: { status: number; body: any };
  readonly b: { status: number; body: any };
  readonly finalRow: any;
}

function markerPath(dir: string, name: string): string {
  return join(dir, name);
}

function clearPoint(dir: string, point: string): void {
  for (const kind of ["arm", "claimed", "paused", "go", "released"]) rmSync(markerPath(dir, `${kind}.${point}`), { force: true });
}

function armPoint(dir: string, point: string): void {
  clearPoint(dir, point);
  writeFileSync(markerPath(dir, `arm.${point}`), "");
}

/** The release marker's final content, once the pause's own poll writes it. */
async function readReleased(dir: string, point: string, budgetMs = 5_000): Promise<string> {
  const path = markerPath(dir, `released.${point}`);
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.length > 0) return text;
    } catch {
      /* not written yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return "";
}

/** The expected final status after A's and B's writes (the non-status op leaves it). */
function expectedStatus(spec: CaseSpec): unknown {
  if (spec.a.op === "status") return spec.a.status;
  if (spec.b.op === "status") return spec.b.status;
  return spec.seed.status;
}

/** The expected final tier after A's and B's writes (the non-promote op leaves it). */
function expectedTier(spec: CaseSpec): unknown {
  if (spec.a.op === "promote") return spec.a.defaultTrustTier;
  if (spec.b.op === "promote") return spec.b.defaultTrustTier;
  return spec.seed.defaultTrustTier;
}

/**
 * One exclusion run: A is paused at `stage` (holding the key in the production
 * build; the always-free control acquires nothing), B's arrival and admission
 * markers are armed only after A pauses, and A is released only after the
 * admission window. The observation records the fixture steps it saw, so a
 * missing arrival marker or a timed-out release cannot read as "excluded". The
 * window is polled for up to ADMISSION_WINDOW_MS after reading B's arrival
 * release, not watched to the end of A's hold; A's pause release and B's
 * arrival release are both read back.
 */
async function runExclusionCase(h: HarperInstance, dir: string, spec: CaseSpec): Promise<ExclusionObservation> {
  const point = STAGE_POINT[spec.stage];
  const id = `agent-s2a-x-${spec.key}`;
  await seedAgentAt(h, id, spec.seed);
  for (const p of [point, LOCK_ARRIVED, LOCK_ADMITTED]) clearPoint(dir, p);

  armPoint(dir, point);
  const aPending = mutateAt(h, { ...spec.a, id });
  const aPaused = await waitFor(markerPath(dir, `paused.${point}`), 20_000);
  if (!aPaused) throw new Error(`fixture: A never paused at ${spec.stage} (${spec.key})`);
  const aPauseMarker = readFileSync(markerPath(dir, `paused.${point}`), "utf8");

  armPoint(dir, LOCK_ARRIVED);
  const bPending = mutateAt(h, { ...spec.b, id });
  const bArrived = await waitFor(markerPath(dir, `paused.${LOCK_ARRIVED}`), 10_000);
  if (!bArrived) throw new Error(`fixture: B never reached the lock (${spec.key})`);
  const bArrivalMarker = readFileSync(markerPath(dir, `paused.${LOCK_ARRIVED}`), "utf8");

  armPoint(dir, LOCK_ADMITTED);
  writeFileSync(markerPath(dir, `go.${LOCK_ARRIVED}`), "");
  const bArrivalRelease = await readReleased(dir, LOCK_ARRIVED);

  const bAdmittedDuringHold = await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), ADMISSION_WINDOW_MS);
  if (bAdmittedDuringHold) writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");

  writeFileSync(markerPath(dir, `go.${point}`), "");
  const aRelease = await readReleased(dir, point);
  const a = await aPending;

  if (!bAdmittedDuringHold) {
    const admittedAfterRelease = await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), 10_000);
    if (!admittedAfterRelease) throw new Error(`fixture: B's admission marker was missing after A's release (${spec.key})`);
    writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");
  }
  const b = await bPending;
  const finalRow = await storedAgentAt(h, id);
  return {
    aPaused, aPauseMarker, bArrived, bArrivalMarker, bArrivalRelease,
    bAdmittedDuringHold, aRelease, a, b, finalRow,
  };
}

/** The exclusion assertion: B's admission marker was absent when sampled during
 *  A's pause, and both commands answered 200. The surviving fields show the
 *  final row; they do not observe B's basis or watch the whole hold. */
function assertExclusion(obs: ExclusionObservation, spec: CaseSpec): void {
  expect(obs.aPaused, "fixture: A never paused").toBe(true);
  expect(obs.aPauseMarker.length > 0, "fixture: A's pause marker is empty").toBe(true);
  expect(obs.bArrived, "fixture: B never reached the lock").toBe(true);
  expect(obs.bArrivalMarker.length > 0, "fixture: B's arrival marker is empty").toBe(true);
  expect(obs.bArrivalRelease, "fixture: B's arrival was released by a timeout").toBe("go");
  expect(obs.aRelease, "fixture: A's pause was released by a timeout").toBe("go");
  expect(obs.bAdmittedDuringHold, "B was admitted during A's pause").toBe(false);
  expect(obs.b.status, `B ended ${obs.b.status} ${JSON.stringify(obs.b.body)} (${spec.key})`).toBe(200);
  expect(obs.a.status, `A ended ${obs.a.status} ${JSON.stringify(obs.a.body)} (${spec.key})`).toBe(200);
}

const MATRIX_STAGES: readonly Stage[] = ["after-read", "before-commit", "before-verify"];
const MATRIX_COMBOS: ReadonlyArray<Omit<CaseSpec, "stage">> = [
    {
      key: "s-deact-p-endorse", a: { op: "status", status: "deactivated" }, b: { op: "promote", defaultTrustTier: "endorsed" },
      seed: { kind: "agent", status: "active", defaultTrustTier: "unverified" },
    },
    {
      key: "s-active-p-corroborate", a: { op: "status", status: "active" }, b: { op: "promote", defaultTrustTier: "corroborated" },
      seed: { kind: "agent", status: "deactivated", defaultTrustTier: "unverified" },
    },
    {
      key: "p-endorse-s-deact", a: { op: "promote", defaultTrustTier: "endorsed" }, b: { op: "status", status: "deactivated" },
      seed: { kind: "agent", status: "active", defaultTrustTier: "unverified" },
    },
    {
      key: "p-corroborate-s-active", a: { op: "promote", defaultTrustTier: "corroborated" }, b: { op: "status", status: "active" },
      seed: { kind: "agent", status: "deactivated", defaultTrustTier: "unverified" },
    },
  ];

describe("flair#3489 slice 2a — the exclusion matrix on the real primaryStore", () => {
  for (const combo of MATRIX_COMBOS) {
    for (const stage of MATRIX_STAGES) {
      const spec: CaseSpec = { ...combo, stage };
      test(`${combo.key}, A paused ${stage}: B's admission marker is absent when sampled; both writes then survive`, async () => {
        const obs = await runExclusionCase(main(), pauseDir, spec);
        assertExclusion(obs, spec);
        // Both commands answered 200 and the final row holds both writes. B's
        // basis is not observed.
        expect(obs.b.body.stored.id).toBe(`agent-s2a-x-${spec.key}`);
        expect(obs.finalRow.status, "the final status").toBe(expectedStatus(spec));
        expect(obs.finalRow.defaultTrustTier, "the final tier").toBe(expectedTier(spec));
      }, 45_000);
    }
  }

  test("the committed row is visible after unlock while A's HTTP response is paused", async () => {
    const point = "agent-admin-mutation-after-unlock";
    const id = "agent-s2a-x-unlock-visible";
    await seedAgent(id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    clearPoint(pauseDir, point);
    armPoint(pauseDir, point);
    const aPending = mutate({ op: "status", id, status: "deactivated" });
    const paused = await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000);
    try {
      expect(paused, "A never paused after unlocking").toBe(true);
      // The key is free: a second command runs to completion while A's response waits.
      const b = await mutate({ op: "promote", id, defaultTrustTier: "endorsed" });
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      const row = await storedAgent(id);
      expect(row.status).toBe("deactivated");
      expect(row.defaultTrustTier).toBe("endorsed");
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const a = await aPending;
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(await readReleased(pauseDir, point)).toBe("go");
  }, 45_000);

  test("two different ids progress independently while one is held", async () => {
    const point = STAGE_POINT["after-read"];
    const idA = "agent-s2a-x-other-a";
    const idB = "agent-s2a-x-other-b";
    await seedAgent(idA, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    await seedAgent(idB, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    clearPoint(pauseDir, point);
    armPoint(pauseDir, point);
    const aPending = mutate({ op: "status", id: idA, status: "deactivated" });
    const paused = await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000);
    try {
      expect(paused, "A never paused, so the hold was not observed").toBe(true);
      const b = await mutate({ op: "promote", id: idB, defaultTrustTier: "corroborated" });
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      const storedB = await storedAgent(idB);
      expect(storedB.defaultTrustTier).toBe("corroborated");
      expect(storedB.status).toBe("active");
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const a = await aPending;
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect((await storedAgent(idA)).status).toBe("deactivated");
  }, 45_000);
});

describe("flair#3489 R5 — an ordinary PATCH of the same id during a status command's hold", () => {
  test("the PATCH waits for the command's key, the command answers 200, then the PATCH applies", async () => {
    // Slice 3 converts the ordinary Agent PATCH to this same key, so it no
    // longer commits during the hold: it is not admitted until the command
    // releases, the command's committed-basis confirmation then passes, and the
    // PATCH writes afterwards.
    const commandPoint = STAGE_POINT["after-read"];
    const arrivedPoint = "agent-lock-arrived";
    const id = "agent-s2a-r5-patch";
    await seedAgent(id, { kind: "agent", status: "active" });
    clearPoint(pauseDir, commandPoint);
    clearPoint(pauseDir, arrivedPoint);
    armPoint(pauseDir, commandPoint);
    const aPending = mutate({ op: "status", id, status: "deactivated" });
    const paused = await waitFor(markerPath(pauseDir, `paused.${commandPoint}`), 20_000);
    expect(paused, "the command never paused after its basis read").toBe(true);
    armPoint(pauseDir, arrivedPoint);
    const patchPending = send(`${main().httpURL}/Agent/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ status: "active" }),
      signal: AbortSignal.timeout(30_000),
    });
    const arrived = await waitFor(markerPath(pauseDir, `paused.${arrivedPoint}`), 20_000);
    try {
      expect(arrived, "the PATCH never reached the key").toBe(true);
      writeFileSync(markerPath(pauseDir, `go.${arrivedPoint}`), "");
      writeFileSync(markerPath(pauseDir, `go.${commandPoint}`), "");
      const a = await aPending;
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const res = await patchPending;
      const text = await res.text();
      expect([200, 204], text.slice(0, 300)).toContain(res.status);
      expect((await storedAgent(id)).status, "the PATCH applies after the command").toBe("active");
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${arrivedPoint}`), "");
      writeFileSync(markerPath(pauseDir, `go.${commandPoint}`), "");
    }
  }, 45_000);
});

describe("creation refusals under the Agent lock", () => {
  const principal = { op: "addPrincipal", kind: "human", name: "New", admin: false,
    runtime: null, defaultTrustTier: "endorsed", publicKey: "A".repeat(43) };
  const insert = { op: "insertAgent", publicKey: principal.publicKey, mode: "ordinary" };

  test("an existing fence blocks creates and write-back", async () => {
    const id = "create-fenced";
    expect((await run({ op: "mark", id })).marked).toBe(true);
    try {
      for (const command of [insert, { ...insert, mode: "bootstrap" }, principal]) {
        expect(await mutate({ ...command, id })).toEqual({
          status: 503, body: { error: "write_outcome_unknown", remedy: OUTCOME_REMEDY },
        });
        expect(await storedAgentRows(main(), id)).toEqual([]);
        expect((await run({ op: "fence", id })).fenced).toBe(true);
      }
      await seedAgent(id, { kind: "agent", status: "active" });
      const before = await storedAgent(id);
      expect(await mutate({ ...principal, id })).toEqual({
        status: 503, body: { error: "write_outcome_unknown", remedy: OUTCOME_REMEDY },
      });
      expect(await storedAgent(id)).toEqual(before);
      expect((await run({ op: "fence", id })).fenced).toBe(true);
    } finally {
      await run({ op: "clear", id });
    }
  }, 60_000);

  for (const [kind, error] of [["surface", "surface_principal_dormant"], ["service", "principal_policy_invalid"]]) {
    test(`${kind} refusals preserve the row and version`, async () => {
      const id = `admin-create-${kind}`;
      await seedAgent(id, { kind });
      const before = await storedAgent(id);
      const version = (await run({ op: "row-version", id })).version;
      expect(typeof version).toBe("number");
      for (const command of [principal, { op: "prepare", for: "addPrincipal" }, { op: "prepare", for: "rotateKey" },
        { op: "rotateKey", expectedVersion: String(version), publicKey: "A".repeat(43) }]) {
        expect(await mutate({ ...command, id })).toEqual({ status: 403, body: { error } });
        expect(await storedAgent(id)).toEqual(before);
        expect((await run({ op: "row-version", id })).version).toBe(version);
      }
    }, 60_000);
  }

  test("duplicate id and foreign home conflicts preserve the row and version", async () => {
    const id = "admin-create-foreign";
    await seedAgent(id, { kind: "agent", originatorInstanceId: "foreign" });
    const before = await storedAgent(id);
    const version = (await run({ op: "row-version", id })).version;
    expect(typeof version).toBe("number");
    for (const [command, error] of [[insert, "agent_already_exists"], [principal, "originator_instance_immutable"]] as const) {
      expect(await mutate({ ...command, id })).toEqual({ status: 409, body: { error } });
      expect(await storedAgent(id)).toEqual(before);
      expect((await run({ op: "row-version", id })).version).toBe(version);
    }
  }, 60_000);
});

describe("flair#3489 R4 — recheck on an absent id and a non-admin recheck", () => {
  test("recheck on an absent id is 404 agent_not_found and does not clear its fence", async () => {
    const id = "agent-s2a-absent-fenced";
    expect((await run({ op: "mark", id })).marked).toBe(true);
    const res = await mutate({ op: "recheck", id });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "agent_not_found" });
    expect((await run({ op: "fence", id })).fenced, "a 404 recheck cleared the fence").toBe(true);
    // The retained fence still refuses a non-establishing promotion.
    const refused = await mutate({ op: "promote", id, defaultTrustTier: "endorsed" });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe("write_outcome_unknown");
    await run({ op: "clear", id });
    expect((await run({ op: "fence", id })).fenced).toBe(false);
  }, 45_000);

  test("a non-admin recheck, rotation preparation and rotateKey are 403 forbidden over the wire and leave the row and version unchanged", async () => {
    const kp = nacl.sign.keyPair();
    const id = "agent-s2a-r4-nonadmin";
    await seedAgent(id, { kind: "agent", role: "agent", status: "active", publicKey: Buffer.from(kp.publicKey).toString("base64") });
    const path = "/AgentAdminMutation";
    const signedPost = async (body: Record<string, unknown>): Promise<{ status: number; body: any }> => {
      const ts = Date.now().toString();
      const nonce = randomUUID();
      const payload = `${id}:${ts}:${nonce}:POST:${path}`;
      const sig = nacl.sign.detached(new TextEncoder().encode(payload), kp.secretKey);
      const res = await send(`${main().httpURL}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const before = await storedAgent(id);
    const version = await rowVersionAt(main(), id);
    for (const body of [
      { op: "recheck", id },
      { op: "prepare", id, for: "rotateKey" },
      { op: "rotateKey", id, expectedVersion: version, publicKey: "A".repeat(43) },
    ]) {
      const answer = await signedPost(body);
      expect(answer.status, `${body.op}: ${JSON.stringify(answer.body)}`).toBe(403);
      expect(answer.body).toEqual({ error: "forbidden" });
      expect(await storedAgent(id), `${body.op}: the whole row is unchanged`).toEqual(before);
      expect(await rowVersionAt(main(), id), `${body.op}: the stored version is unchanged`).toBe(version);
    }
  }, 45_000);
});

describe("flair#3489 R4 — recheck's server contract", () => {
  test("an unfenced recheck returns selected stored fields and leaves the observed row and version unchanged", async () => {
    const id = "agent-s2a-r4-ok";
    await seedAgent(id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    const before = await storedAgent(id);
    const versionBefore = (await run({ op: "row-version", id })).version;
    const res = await mutate({ op: "recheck", id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.op).toBe("recheck");
    expect(res.body.fence_cleared).toBe(false);
    expect(res.body.stored).toEqual({ id, status: "active", defaultTrustTier: "unverified", updatedAt: before.updatedAt });
    const after = await storedAgent(id);
    expect(after).toEqual(before);
    expect(typeof versionBefore).toBe("number");
    expect((await run({ op: "row-version", id })).version, "the row's version is unchanged").toBe(versionBefore);
  }, 60_000);

  test("a fenced recheck clears the fence and returns selected stored fields", async () => {
    const id = "agent-s2a-r4-fenced-ok";
    await seedAgent(id, { kind: "agent", status: "deactivated", defaultTrustTier: "corroborated" });
    const before = await storedAgent(id);
    const versionBefore = (await run({ op: "row-version", id })).version;
    expect((await run({ op: "mark", id })).marked).toBe(true);
    const res = await mutate({ op: "recheck", id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fence_cleared).toBe(true);
    expect(res.body.stored).toEqual({ id, status: "deactivated", defaultTrustTier: "corroborated", updatedAt: before.updatedAt });
    expect((await run({ op: "fence", id })).fenced).toBe(false);
    const after = await storedAgent(id);
    expect(after).toEqual(before);
    expect((await run({ op: "row-version", id })).version, "recheck leaves the fenced row's version unchanged").toBe(versionBefore);
  }, 60_000);

  test("a row without the optional timestamp answers without one", async () => {
    const id = "agent-s2a-r4-no-timestamp";
    const seeded = await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", kind: "agent", status: "active", createdAt: "2000-01-01T00:00:00.000Z" }],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const res = await mutate({ op: "recheck", id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(res.body.stored, "updatedAt")).toBe(false);
    expect(res.body.stored).toEqual({ id, status: "active", defaultTrustTier: undefined });
  }, 60_000);

  test("a recheck concurrent with a held status write waits, keeps the fence, then reads the newly committed status", async () => {
    const point = STAGE_POINT["after-read"];
    const id = "agent-s2a-r4-held";
    await seedAgent(id, { kind: "agent", status: "active" });
    expect((await run({ op: "mark", id })).marked).toBe(true);
    for (const p of [point, LOCK_ARRIVED, LOCK_ADMITTED]) clearPoint(pauseDir, p);

    armPoint(pauseDir, point);
    const statusPending = mutate({ op: "status", id, status: "deactivated" });
    expect(await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000), "the status write never reached its pre-staging pause").toBe(true);

    armPoint(pauseDir, LOCK_ARRIVED);
    const recheckPending = mutate({ op: "recheck", id });
    expect(await waitFor(markerPath(pauseDir, `paused.${LOCK_ARRIVED}`), 10_000), "recheck never reached the lock").toBe(true);
    armPoint(pauseDir, LOCK_ADMITTED);
    writeFileSync(markerPath(pauseDir, `go.${LOCK_ARRIVED}`), "");
    expect(await readReleased(pauseDir, LOCK_ARRIVED)).toBe("go");

    // Sampled, not watched: within this window recheck was not admitted while
    // the status write held the key.
    const admittedDuringHold = await waitFor(markerPath(pauseDir, `paused.${LOCK_ADMITTED}`), 400);
    expect(admittedDuringHold, "recheck was admitted during the status write's hold").toBe(false);
    expect((await run({ op: "fence", id })).fenced, "the fence is retained while the status write is held").toBe(true);

    writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    const statusResult = await statusPending;
    expect(statusResult.status, JSON.stringify(statusResult.body)).toBe(200);
    expect((await storedAgent(id)).status).toBe("deactivated");

    const admittedAfterRelease = await waitFor(markerPath(pauseDir, `paused.${LOCK_ADMITTED}`), 10_000);
    expect(admittedAfterRelease, "recheck was never admitted after the status write released the key").toBe(true);
    writeFileSync(markerPath(pauseDir, `go.${LOCK_ADMITTED}`), "");
    const recheckResult = await recheckPending;
    expect(recheckResult.status, JSON.stringify(recheckResult.body)).toBe(200);
    expect(recheckResult.body.fence_cleared).toBe(true);
    expect(recheckResult.body.stored.status, "recheck read the newly committed status").toBe("deactivated");
    expect((await run({ op: "fence", id })).fenced, "the successful recheck cleared the fence").toBe(false);
  }, 90_000);
});

describe("flair#3489 slice 2a — negative control: the same cases against an always-free lock build", () => {
  test("each exclusion case fails because B was admitted during A's pause", async () => {
    const h = freeHarper;
    if (!h) throw new Error("fixture: the control instance did not start");
    const wrong: string[] = [];
    for (const combo of MATRIX_COMBOS) {
      for (const stage of MATRIX_STAGES) {
        const spec: CaseSpec = { ...combo, stage };
        try {
          const obs = await runExclusionCase(h, freePauseDir, spec);
          assertExclusion(obs, spec);
          wrong.push(`${spec.key}/${stage}: the exclusion assertion passed against an always-free lock`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("B was admitted during A's pause")) wrong.push(`${spec.key}/${stage}: ${message}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 180_000);
});

describe("flair#3489 slice 2a — a rejected settlement result after the owned transaction applied", () => {
  test("the write applies, the id is fenced, promotion is refused and recheck recovers", async () => {
    const h = rejectHarper;
    if (!h) throw new Error("fixture: the fault instance did not start");
    const id = "agent-s2a-b1-reject";
    await seedAgentAt(h, id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    writeFileSync(join(rejectPauseDir, "reject-settlement"), "");
    const response = await mutateAt(h, { op: "status", id, status: "deactivated" });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(OUTCOME_REMEDY);
    expect((await storedAgentAt(h, id)).status, "the owned transaction applied before its result was rejected").toBe("deactivated");

    const refused = await mutateAt(h, { op: "promote", id, defaultTrustTier: "endorsed" });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe("write_outcome_unknown");
    expect((await storedAgentAt(h, id)).defaultTrustTier).toBe("unverified");

    const cleared = await mutateAt(h, { op: "recheck", id });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.fence_cleared).toBe(true);
    expect(cleared.body.stored.status).toBe("deactivated");

    const promoted = await mutateAt(h, { op: "promote", id, defaultTrustTier: "endorsed" });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect((await storedAgentAt(h, id)).defaultTrustTier).toBe("endorsed");
  }, 90_000);

  test("a rejected settlement of a rotation applies the new key, fences the id and answers write_outcome_unknown", async () => {
    const h = rejectHarper;
    if (!h) throw new Error("fixture: the fault instance did not start");
    const id = "agent-s2b-b1-rotate-reject";
    const oldKey = seededKey(1);
    const newKey = seededKey(2);
    await seedAgentAt(h, id, { kind: "agent", status: "active", publicKey: oldKey });
    const version = await rowVersionAt(h, id);
    writeFileSync(join(rejectPauseDir, "reject-settlement"), "");
    const response = await mutateAt(h, { op: "rotateKey", id, expectedVersion: version, publicKey: newKey });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect(response.body.remedy).toBe(OUTCOME_REMEDY);
    expect((await storedAgentAt(h, id)).publicKey, "the owned transaction applied before its result was rejected").toBe(newKey);
    expect((await testResourceAt(h, { op: "fence", id })).fenced, "the id is fenced").toBe(true);
  }, 90_000);
});

// ---- slice 2b-ii: rotateKey under the Agent lock ---------------------------

/** The canonical base64url encoding of 32 bytes of one value. */
function seededKey(seed: number): string {
  return Buffer.alloc(32, seed).toString("base64url");
}

/** The uncached stored version of one id, encoded as the rotation carries it. */
async function rowVersionAt(h: HarperInstance, id: string): Promise<string> {
  const result = await testResourceAt(h, { op: "row-version", id });
  return String(result.version);
}

interface RotationExclusion {
  readonly admittedDuringHold: boolean;
  readonly a: { status: number; body: any };
  readonly b: { status: number; body: any };
  readonly row: any;
}

/**
 * A status change and a rotation of one id, A first: A is paused at its basis
 * read; B's admission is sampled for ADMISSION_WINDOW_MS while A is paused,
 * then A is released and B runs to completion. With `aRotation`, A is the
 * rotation (a version captured before the pause) and B is the status change;
 * otherwise A is the status change and B is a rotateKey whose prepare ran
 * before A, so B's version predates A's change. With acquisition enabled that
 * B answers 409.
 */
async function runRotationExclusion(h: HarperInstance, dir: string, aRotation: boolean): Promise<RotationExclusion> {
  const id = aRotation ? "agent-s2b-rx-rotate-first" : "agent-s2b-rx-status-first";
  const oldKey = seededKey(1);
  const newKey = seededKey(2);
  await seedAgentAt(h, id, { kind: "agent", status: "active", publicKey: oldKey });
  // Status first: the rotation's basis is prepared BEFORE the hold.
  let preparedVersion: string | undefined;
  if (!aRotation) {
    const prepared = await mutateAt(h, { op: "prepare", id, for: "rotateKey" });
    if (prepared.status !== 200 || typeof prepared.body?.version !== "string") {
      throw new Error(`fixture: prepare answered ${prepared.status} ${JSON.stringify(prepared.body)}`);
    }
    preparedVersion = prepared.body.version;
  }
  const version = await rowVersionAt(h, id);
  const point = aRotation ? "agent-admin-mutation-rotation-after-read" : STAGE_POINT["after-read"];
  clearPoint(dir, point);
  clearPoint(dir, LOCK_ARRIVED);
  clearPoint(dir, LOCK_ADMITTED);
  armPoint(dir, point);

  const aRotationCommand = { op: "rotateKey", id, expectedVersion: version, publicKey: newKey };
  const aStatusCommand = { op: "status", id, status: "deactivated" };
  const aPending = mutateAt(h, aRotation ? aRotationCommand : aStatusCommand);
  if (!(await waitFor(markerPath(dir, `paused.${point}`), 20_000))) throw new Error("fixture: A never paused at its basis read");

  armPoint(dir, LOCK_ARRIVED);
  const bPending = aRotation
    ? mutateAt(h, { op: "status", id, status: "deactivated" })
    : mutateAt(h, { op: "rotateKey", id, expectedVersion: preparedVersion, publicKey: newKey });
  if (!(await waitFor(markerPath(dir, `paused.${LOCK_ARRIVED}`), 10_000))) throw new Error("fixture: B never reached the lock");

  armPoint(dir, LOCK_ADMITTED);
  writeFileSync(markerPath(dir, `go.${LOCK_ARRIVED}`), "");
  if ((await waitForText(markerPath(dir, `released.${LOCK_ARRIVED}`), 10_000)) !== "go") throw new Error("fixture: B's arrival was not released by its go marker");
  const admittedDuringHold = await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), ADMISSION_WINDOW_MS);
  if (admittedDuringHold) writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");

  writeFileSync(markerPath(dir, `go.${point}`), "");
  const a = await aPending;
  if (!admittedDuringHold) {
    if (!(await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), 10_000))) {
      throw new Error("fixture: B was never admitted after A's release");
    }
    writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");
    if ((await waitForText(markerPath(dir, `released.${LOCK_ADMITTED}`), 10_000)) !== "go") {
      throw new Error("fixture: B's admission was not released by its go marker");
    }
  }
  const b = await bPending;
  return { admittedDuringHold, a, b, row: await storedAgentAt(h, id) };
}

describe("flair#3489 slice 2b-ii — rotateKey under the Agent lock", () => {
  test("a held id refuses the rotation with agent_busy and writes nothing", async () => {
    const id = "agent-s2b-rotate-busy";
    const oldKey = seededKey(1);
    await seedAgent(id, { kind: "agent", status: "active", publicKey: oldKey });
    const version = await rowVersionAt(main(), id);
    const before = await storedAgent(id);
    const point = STAGE_POINT["after-read"];
    clearPoint(pauseDir, point);
    armPoint(pauseDir, point);
    const held = mutate({ op: "status", id, status: "deactivated" });
    try {
      if (!(await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000))) throw new Error("fixture: the holder never paused");
      const refused = await mutate({ op: "rotateKey", id, expectedVersion: version, publicKey: seededKey(2) });
      expect(refused.status, JSON.stringify(refused.body)).toBe(503);
      expect(refused.body.error).toBe("agent_busy");
      expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
      expect(await rowVersionAt(main(), id), "the stored version is unchanged").toBe(version);
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const holder = await held;
    expect(holder.status, "the holder outlived its hold limit").toBe(503);
  }, 90_000);

  test("a held id refuses the IdP principal create with agent_busy and leaves the row unchanged", async () => {
    const id = "agent-s2c-idp-busy";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const before = await storedAgent(id);
    const point = STAGE_POINT["after-read"];
    clearPoint(pauseDir, point);
    armPoint(pauseDir, point);
    // A held status command, not a create: a held create of this id would hold
    // the creation gate too, so the refusal would not show the id lock.
    const held = mutate({ op: "status", id, status: "deactivated" });
    try {
      if (!(await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000))) throw new Error("fixture: the holder never paused");
      const refused = await mutate({ op: "insertIdpPrincipal", id, kind: "human", idpProvider: "github", idpSubject: "octocat" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(503);
      expect(refused.body.error).toBe("agent_busy");
      expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const holder = await held;
    expect(holder.status, "the holder outlived its hold limit").toBe(503);
  }, 90_000);

  test("a status change then a rotation prepared before it: B is not admitted during the sampled window of A's pause after its basis read, then answers 409 and leaves A's status and the old key", async () => {
    const obs = await runRotationExclusion(main(), pauseDir, false);
    expect(obs.admittedDuringHold, "B was admitted during A's pause").toBe(false);
    expect(obs.a.status, JSON.stringify(obs.a.body)).toBe(200);
    expect(obs.b.status, JSON.stringify(obs.b.body)).toBe(409);
    expect(obs.b.body.error).toBe("stored_row_changed");
    expect(obs.row.status, "A's status is stored").toBe("deactivated");
    expect(obs.row.publicKey, "the rotation was refused, not applied").toBe(seededKey(1));
  }, 90_000);

  test("a rotation then a status change of the same id: B is not admitted during the sampled window of A's pause after its basis read, and both writes survive", async () => {
    const obs = await runRotationExclusion(main(), pauseDir, true);
    expect(obs.admittedDuringHold, "B was admitted during A's pause").toBe(false);
    expect(obs.a.status, JSON.stringify(obs.a.body)).toBe(200);
    expect(obs.b.status, JSON.stringify(obs.b.body)).toBe(200);
    expect(obs.row.status).toBe("deactivated");
    expect(obs.row.publicKey).toBe(seededKey(2));
  }, 90_000);

  test("a wrong expectedVersion answers 409 and leaves the row unchanged", async () => {
    const id = "agent-s2b-rotate-stale";
    const oldKey = seededKey(1);
    const oldUpdatedAt = "2000-01-01T00:00:00.000Z";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: oldKey, updatedAt: oldUpdatedAt });
    const version = await rowVersionAt(main(), id);
    const before = await storedAgent(id);
    const refused = await mutate({ op: "rotateKey", id, expectedVersion: String(Number(version) + 1), publicKey: seededKey(2) });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toBe("stored_row_changed");
    expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
    expect((await storedAgent(id)).updatedAt).toBe(oldUpdatedAt);
    expect(await rowVersionAt(main(), id), "the stored version is unchanged").toBe(version);
  }, 60_000);

  test("a rotation whose prepare found no row answers 404 agent_not_found", async () => {
    const id = "agent-s2b-rotate-absent";
    const prepared = await mutate({ op: "prepare", id, for: "rotateKey" });
    expect(prepared.status).toBe(404);
    expect(prepared.body.error).toBe("agent_not_found");
    const rotated = await mutate({ op: "rotateKey", id, expectedVersion: "1", publicKey: seededKey(2) });
    expect(rotated.status).toBe(404);
    expect(rotated.body.error).toBe("agent_not_found");
  }, 60_000);

  test("negative control: with acquisition disabled, B is admitted during the sampled window of A's pause in both orders", async () => {
    const h = freeHarper;
    if (!h) throw new Error("fixture: the control instance did not start");
    for (const aRotation of [false, true]) {
      const obs = await runRotationExclusion(h, freePauseDir, aRotation);
      expect(obs.admittedDuringHold, `aRotation=${aRotation}: B was not admitted during A's pause`).toBe(true);
    }
  }, 180_000);
});

interface RemovalExclusion {
  readonly admittedDuringHold: boolean;
  readonly a: { status: number; body: any };
  readonly b: { status: number; body: any };
  readonly row: any;
}

/**
 * A status change and a removal of one id, in both orders. When A is the
 * removal, B is the status change; otherwise A is the status change and B is a
 * removal whose prepare ran before A, so B's version predates A's change.
 * B's request arrives while A is held at its pause point.
 */
async function runRemovalExclusion(h: HarperInstance, dir: string, aRemoval: boolean): Promise<RemovalExclusion> {
  const id = aRemoval ? "agent-s2b-rr-remove-first" : "agent-s2b-rr-status-first";
  await seedAgentAt(h, id, { kind: "agent", status: "active", publicKey: seededKey(1) });
  let preparedVersion: string | undefined;
  if (!aRemoval) {
    const prepared = await mutateAt(h, { op: "prepare", id, for: "remove" });
    if (prepared.status !== 200 || typeof prepared.body?.version !== "string") {
      throw new Error(`fixture: prepare answered ${prepared.status} ${JSON.stringify(prepared.body)}`);
    }
    preparedVersion = prepared.body.version;
  }
  const version = await rowVersionAt(h, id);
  const point = aRemoval ? "agent-admin-mutation-remove-after-read" : STAGE_POINT["after-read"];
  clearPoint(dir, point);
  clearPoint(dir, LOCK_ARRIVED);
  clearPoint(dir, LOCK_ADMITTED);
  armPoint(dir, point);

  const aCommand = aRemoval ? { op: "remove", id, expectedVersion: version } : { op: "status", id, status: "deactivated" };
  const bCommand = aRemoval
    ? { op: "status", id, status: "deactivated" }
    : { op: "remove", id, expectedVersion: preparedVersion };
  const aPending = mutateAt(h, aCommand);
  if (!(await waitFor(markerPath(dir, `paused.${point}`), 20_000))) throw new Error("fixture: A never paused");

  armPoint(dir, LOCK_ARRIVED);
  const bPending = mutateAt(h, bCommand);
  if (!(await waitFor(markerPath(dir, `paused.${LOCK_ARRIVED}`), 10_000))) throw new Error("fixture: B never reached the lock");

  armPoint(dir, LOCK_ADMITTED);
  writeFileSync(markerPath(dir, `go.${LOCK_ARRIVED}`), "");
  if ((await waitForText(markerPath(dir, `released.${LOCK_ARRIVED}`), 10_000)) !== "go") throw new Error("fixture: B's arrival was not released");
  const admittedDuringHold = await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), ADMISSION_WINDOW_MS);
  if (admittedDuringHold) writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");

  writeFileSync(markerPath(dir, `go.${point}`), "");
  const a = await aPending;
  if (!admittedDuringHold) {
    if (!(await waitFor(markerPath(dir, `paused.${LOCK_ADMITTED}`), 10_000))) throw new Error("fixture: B was never admitted after A's release");
    writeFileSync(markerPath(dir, `go.${LOCK_ADMITTED}`), "");
    if ((await waitForText(markerPath(dir, `released.${LOCK_ADMITTED}`), 10_000)) !== "go") throw new Error("fixture: B's admission was not released");
  }
  const b = await bPending;
  return { admittedDuringHold, a, b, row: await storedAgentAt(h, id) };
}

describe("flair#3489 slice 2b-ii — remove under the Agent lock", () => {
  test("a held id refuses the removal with agent_busy and deletes nothing", async () => {
    const id = "agent-s2b-remove-busy";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const version = await rowVersionAt(main(), id);
    const before = await storedAgent(id);
    const point = STAGE_POINT["after-read"];
    clearPoint(pauseDir, point);
    armPoint(pauseDir, point);
    const held = mutate({ op: "status", id, status: "deactivated" });
    try {
      if (!(await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000))) throw new Error("fixture: the holder never paused");
      const refused = await mutate({ op: "remove", id, expectedVersion: version });
      expect(refused.status, JSON.stringify(refused.body)).toBe(503);
      expect(refused.body.error).toBe("agent_busy");
      expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
      expect(await rowVersionAt(main(), id), "the stored version is unchanged").toBe(version);
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const holder = await held;
    expect(holder.status, "the holder outlived its hold limit").toBe(503);
  }, 90_000);

  test("a status change then a removal prepared before it: B is not admitted during the sampled window of A's pause, answers 409 and leaves the row stored with A's status", async () => {
    const obs = await runRemovalExclusion(main(), pauseDir, false);
    expect(obs.admittedDuringHold, "B was admitted during A's pause").toBe(false);
    expect(obs.a.status, JSON.stringify(obs.a.body)).toBe(200);
    expect(obs.b.status, JSON.stringify(obs.b.body)).toBe(409);
    expect(obs.b.body.error).toBe("stored_row_changed");
    expect(obs.row.status, "A's status is stored").toBe("deactivated");
  }, 90_000);

  test("a removal then a status change of the same id: B is not admitted during the sampled window of A's pause, the row is deleted and the later status finds none", async () => {
    const obs = await runRemovalExclusion(main(), pauseDir, true);
    expect(obs.admittedDuringHold, "B was admitted during A's pause").toBe(false);
    expect(obs.a.status, JSON.stringify(obs.a.body)).toBe(200);
    expect(obs.a.body.effect).toBe("deleted");
    expect(obs.b.status, JSON.stringify(obs.b.body)).toBe(404);
    expect(obs.b.body.error).toBe("agent_not_found");
    expect(obs.row, "the row is gone").toBeUndefined();
  }, 90_000);

  test("a removal with a wrong expectedVersion answers 409 and leaves the row unchanged", async () => {
    const id = "agent-s2b-remove-stale";
    const oldUpdatedAt = "2000-01-01T00:00:00.000Z";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(1), updatedAt: oldUpdatedAt });
    const version = await rowVersionAt(main(), id);
    const before = await storedAgent(id);
    const refused = await mutate({ op: "remove", id, expectedVersion: String(Number(version) + 1) });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toBe("stored_row_changed");
    expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
    expect(await rowVersionAt(main(), id), "the stored version is unchanged").toBe(version);
  }, 60_000);

  test("a removal of a fenced id is admitted (the administrator DELETE exemption)", async () => {
    const id = "agent-s2b-remove-fenced";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const version = await rowVersionAt(main(), id);
    expect(await run({ op: "mark", id })).toEqual({ marked: true });
    const removed = await mutate({ op: "remove", id, expectedVersion: version });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.effect).toBe("deleted");
    expect(await storedAgent(id), "the row is gone").toBeUndefined();
  }, 60_000);

  test("negative control: with acquisition disabled, B is admitted during A's pause in both removal orders", async () => {
    const h = freeHarper;
    if (!h) throw new Error("fixture: the control instance did not start");
    for (const aRemoval of [false, true]) {
      const obs = await runRemovalExclusion(h, freePauseDir, aRemoval);
      expect(obs.admittedDuringHold, `aRemoval=${aRemoval}: B was not admitted during A's pause`).toBe(true);
    }
  }, 180_000);

  test("R6: a newer write committed while the removal is held leaves the row stored and the answer is not deleted", async () => {
    // Held after the removal's last confirmation, with its delete staged and not
    // committed, and released within the hold limit: Harper drops the delete.
    const h = rejectHarper;
    if (!h) throw new Error("fixture: the fault instance did not start");
    const id = "agent-s2b-remove-gap";
    await seedAgentAt(h, id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const version = await rowVersionAt(h, id);
    armPoint(rejectPauseDir, BEFORE_OWNED_COMMIT);
    const pending = mutateAt(h, { op: "remove", id, expectedVersion: version });
    try {
      if (!(await waitFor(markerPath(rejectPauseDir, `paused.${BEFORE_OWNED_COMMIT}`), 20_000))) throw new Error("fixture: the removal never paused before its commit");
      // A newer write to the same row through the operations API, which takes no
      // Agent lock.
      const written = await opsAt(h, { operation: "update", database: "flair", table: "Agent", records: [{ id, name: "newer-write" }] });
      expect(written.status, JSON.stringify(written.body)).toBe(200);
    } finally {
      writeFileSync(markerPath(rejectPauseDir, `go.${BEFORE_OWNED_COMMIT}`), "");
    }
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect((await storedAgentAt(h, id))?.name, "the newer row is still stored").toBe("newer-write");
    expect((await testResourceAt(h, { op: "fence", id })).fenced, "the id is fenced").toBe(true);
  }, 60_000);

  test("R6: an update that started before the removal and commits after its last check leaves the row stored and the answer is not deleted", async () => {
    const h = rejectHarper;
    if (!h) throw new Error("fixture: the fault instance did not start");
    const id = "agent-s2b-remove-older";
    const older = "agent-test-older-update";
    await seedAgentAt(h, id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const version = await rowVersionAt(h, id);
    armPoint(rejectPauseDir, older);
    const update = testResourceAt(h, { op: "older-update", id });
    if (!(await waitFor(markerPath(rejectPauseDir, `paused.${older}`), 20_000))) throw new Error("fixture: the older update never paused before its commit");
    armPoint(rejectPauseDir, BEFORE_OWNED_COMMIT);
    const pending = mutateAt(h, { op: "remove", id, expectedVersion: version });
    try {
      if (!(await waitFor(markerPath(rejectPauseDir, `paused.${BEFORE_OWNED_COMMIT}`), 20_000))) throw new Error("fixture: the removal never paused before its commit");
      writeFileSync(markerPath(rejectPauseDir, `go.${older}`), "");
      expect(await update).toEqual({ updated: true });
      expect((await storedAgentAt(h, id))?.name, "the older update is committed").toBe("older-write");
    } finally {
      writeFileSync(markerPath(rejectPauseDir, `go.${older}`), "");
      writeFileSync(markerPath(rejectPauseDir, `go.${BEFORE_OWNED_COMMIT}`), "");
    }
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect((await storedAgentAt(h, id))?.name, "the updated row is still stored").toBe("older-write");
    expect((await testResourceAt(h, { op: "fence", id })).fenced, "the id is fenced").toBe(true);
  }, 60_000);

  test("R6: a row created again between the removal's commit and its read-back is not answered deleted", async () => {
    const id = "agent-s2b-remove-again";
    await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(1) });
    const version = await rowVersionAt(main(), id);
    const point = "agent-admin-mutation-remove-settled";
    armPoint(pauseDir, point);
    const pending = mutate({ op: "remove", id, expectedVersion: version });
    try {
      if (!(await waitFor(markerPath(pauseDir, `paused.${point}`), 20_000))) throw new Error("fixture: the removal never paused after its commit");
      expect(await storedAgent(id), "the removal is committed").toBeUndefined();
      await seedAgent(id, { kind: "agent", status: "active", publicKey: seededKey(2) });
    } finally {
      writeFileSync(markerPath(pauseDir, `go.${point}`), "");
    }
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(503);
    expect(response.body.error).toBe("write_outcome_unknown");
    expect((await storedAgent(id))?.publicKey, "the row created again is still stored").toBe(seededKey(2));
    expect((await run({ op: "fence", id })).fenced, "the id is fenced").toBe(true);
  }, 60_000);
});
