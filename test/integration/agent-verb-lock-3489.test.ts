// agent-verb-lock-3489.test.ts — flair#3489 slice 3, against a REAL Harper:
// the ordinary Agent PATCH, the PUT, the home stamp and the principal
// write-back decide and write in their own transaction under the per-id write
// lock, on a row they read there.
//
// Each of these checks has a case that fails when it is removed: the lock (both
// orders), the commit guard (the outside writers), the fresh read, the second
// own-authority decision, and the create refusal on the fresh row. The
// comparison after settlement is held in
// test/unit-isolated/agent-verb-write-3489.test.ts.
//
// Build prerequisite: dist/resources/*.js (`bun run build`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper } from "../helpers/harper-lifecycle";
import { expectedHarperRoot, linkComponentDependencies } from "../helpers/component-harper-links";

const AFTER_READ = "agent-verb-after-read";
const BEFORE_COMMIT = "agent-verb-before-commit";
const PATCH_PRE = "agent-patch-pre";
const ARRIVED = "agent-lock-arrived";
const ADMITTED = "agent-lock-admitted";
const COMMAND_AFTER_READ = "agent-admin-mutation-after-read";
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
/** The version this run tests: this file also runs in the integration shards, which set no version. */
const HARPER_VERSION: string = JSON.parse(readFileSync(join(expectedHarperRoot(), "package.json"), "utf8")).version;

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }

function mkAgent(prefix: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id: `${prefix}-${randomUUID().slice(0, 8)}`, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** Test-only resource: the fence, the stored version, the helper called directly, and two writers without the key. */
const RESOURCE_SRC = `import { Resource, databases, server, transaction } from "harper";
import { agentContext, internalContext } from "./in-process.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { writeAgentVerb } from "./agent-verb-write.js";
import { existsSync, writeFileSync } from "node:fs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class AgentVerbHold3489 extends Resource {
  async post(data) {
    const table = databases.flair.Agent;
    if (data.op === "mark") { (await import("./agent-write-lock.js")).markAgentWriteOutcomeUnknown(String(data.id)); return { marked: true }; }
    if (data.op === "clear") { (await import("./agent-write-lock.js")).clearAgentWriteOutcomeFence(String(data.id)); return { cleared: true }; }
    if (data.op === "nested") {
      // A verb called inside a section of the same context must throw, never
      // wait for itself or swap the context's transaction — for ANY id.
      const options = { context: this.getContext(), store: table.primaryStore, table, id: String(data.id), admin: true, establishes: false };
      const other = data.other === undefined ? options.id : String(data.other);
      await writeAgentVerb(options, async () => {
        await writeAgentVerb({ ...options, id: other }, async () => ({ kind: "written", value: null }));
        return { kind: "written", value: null };
      });
      return { nested: "no throw" };
    }
    if (data.op === "stage") {
      // A verb that stages the named rows instead of exactly its own, once.
      const context = this.getContext();
      const result = await writeAgentVerb({ context, store: table.primaryStore, table, id: String(data.id), admin: true, establishes: false }, async (fresh) => {
        for (const id of data.rows) await table.put({ ...fresh.row, id, runtime: "staged-runtime" }, context);
        return { kind: "written", value: null };
      });
      return { kind: result.kind };
    }
    if (data.op === "read-fails") {
      // The helper with one of its two reads failing; its own answer is returned.
      const fail = async () => { throw new Error("injected read failure"); };
      const real = table.primaryStore;
      const store = data.source === "store"
        ? { tryLock: (key, onUnlock) => real.tryLock(key, onUnlock), unlock: (key) => real.unlock(key), getEntry: fail }
        : real;
      const result = await writeAgentVerb({ context: this.getContext(), store, table: data.source === "table" ? { get: fail } : table, id: String(data.id), admin: true, establishes: false },
        async () => { throw new Error("decided on a row that was not read"); });
      return result.response;
    }
    if (data.op === "internal") {
      // An in-process PATCH: a trusted internal call, or the agent named in \`as\`.
      const context = data.as === undefined ? internalContext() : agentContext(String(data.as));
      try {
        const result = await server.resources.get("Agent").Resource.patch(String(data.id), data.data, context);
        return result instanceof Response ? { refused: result.status, error: (await result.json()).error } : { refused: null };
      } catch (error) {
        return { refused: error.statusCode, error: error.message };
      }
    }
    if (data.op === "internal-put") {
      // Whether the refusal was thrown: a returned one is a fulfilled result.
      let thrown = false;
      const result = await server.resources.get("Agent").Resource.put(String(data.id), data.data, internalContext()).catch((error) => { thrown = true; return error; });
      return result instanceof Response ? { refused: result.status, thrown, ...(await result.json()) } : { refused: null, thrown };
    }
    if (data.op === "version") {
      const entry = table.primaryStore.getEntry(String(data.id), { uncachedRead: true });
      return { version: entry === undefined ? null : String(entry.version) };
    }
    if (data.op === "fenced") return { fenced: (await import("./agent-write-lock.js")).agentWriteOutcomeUnknown(String(data.id)) };
    if (data.op === "ahead") {
      // Store the row at a version one hour ahead of this server's clock: the
      // whole row, or only the runtime field.
      const ahead = { timestamp: Date.now() + 3600000 };
      const row = { ...table.primaryStore.getEntry(String(data.id), { uncachedRead: true }).value };
      await transaction(ahead, () => data.whole ? table.put(row, ahead) : table.update(row.id, { runtime: "ahead-runtime" }, ahead));
      return { stored: true };
    }
    // The earlier-started competing writer: its transaction takes its read
    // time now, stages an update (or, with \`record\`, stores and deletes that
    // row), and commits only when its go file appears.
    await withOwnedTransaction(this.getContext(), async (ctx) => {
      if (data.record) {
        await table.put(data.record, ctx);
        await table.delete(String(data.id), ctx);
      } else await table.update(String(data.id), data.fields, ctx);
      writeFileSync(process.env.FLAIR_TEST_HOLD_DIR + "/staged." + data.id, "staged");
      const deadline = Date.now() + 15000;
      while (!existsSync(process.env.FLAIR_TEST_HOLD_DIR + "/go." + data.id) && Date.now() < deadline) await sleep(10);
    });
    return { done: true };
  }
}
`;

function buildApp(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-3489-verb-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, "dist", "resources", "agent-verb-write.js"))) {
    throw new Error("agent-verb-lock-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(dir, "dist", "resources", "zz-test-agent-verb-hold-3489.js"), RESOURCE_SRC);
  linkComponentDependencies(dir);
  return dir;
}

let harper: any;
let appDir: string;
let pauseDir: string;
let holdDir: string;

function own(): void {
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (harper.external || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error("refusing: not this file's own Harper");
  }
}

const adminAuth = (): string => `Basic ${Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64")}`;

async function adminOp(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(operation.operation)} returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return JSON.parse(text);
}

async function seed(agent: TestAgent, extra: Record<string, unknown> = {}): Promise<void> {
  await adminOp({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", admin: false, status: "active",
      runtime: "stored-runtime", publicKey: agent.publicKey, createdAt: "2026-01-02T03:04:05.000Z", ...extra }],
  });
}

async function rowIn(id: string): Promise<any | null> {
  const rows = await adminOp({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function patch(path: string, body: unknown, caller: TestAgent, extra: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: header(caller, "PATCH", path), ...extra },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

async function run(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentVerbHold3489`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return res.json();
}

async function command(id: string, body: Record<string, unknown> = { op: "status", status: "deactivated" }): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}/AgentAdminMutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ ...body, id }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

const marker = (name: string): string => join(pauseDir, name);

function clearPoint(point: string): void {
  for (const m of ["arm", "claimed", "paused", "go", "released"]) rmSync(marker(`${m}.${point}`), { force: true });
}

const armPoint = (point: string): void => writeFileSync(marker(`arm.${point}`), "");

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
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

/**
 * Is the admission marker still absent after a bounded sample — the window a
 * held writer must not be admitted in? The arm file is disarmed afterwards, so
 * a pause point that was never reached does not claim the NEXT writer's hold.
 */
async function notAdmitted(point: string, ms: number): Promise<boolean> {
  armPoint(point);
  try {
    return (await waitFor(marker(`paused.${point}`), ms)) === null;
  } finally {
    rmSync(marker(`arm.${point}`), { force: true });
  }
}

const released = async (point: string): Promise<string | null> => waitFor(marker(`released.${point}`), 20_000);

beforeAll(async () => {
  appDir = buildApp();
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-verb-pause-"));
  holdDir = mkdtempSync(join(tmpdir(), "flair-3489-verb-hold-"));
  mkdirSync(pauseDir, { recursive: true });
  harper = await startHarper({
    cwd: appDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir, FLAIR_TEST_HOLD_DIR: holdDir },
  });
  own();
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  for (const dir of [appDir, pauseDir, holdDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("both orders — one id, the ordinary PATCH and an administrator's status command", () => {
  test("order 1: the PATCH holds after its read and the command waits unadmitted, then both writes stand", async () => {
    const agent = mkAgent("verb-order1");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(AFTER_READ);
    clearPoint(ARRIVED);
    clearPoint(ADMITTED);
    armPoint(AFTER_READ);
    const pending = patch(path, { runtime: "patched-runtime" }, agent);
    expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
    armPoint(ARRIVED);
    const cmdPending = command(agent.id);
    expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the command never reached the key").not.toBeNull();
    armPoint(ADMITTED);
    writeFileSync(marker(`go.${ARRIVED}`), "");
    expect(await released(ARRIVED)).toBe("go");
    expect(await notAdmitted(ADMITTED, 400), "the command was admitted while the PATCH held the key").toBe(true);
    writeFileSync(marker(`go.${AFTER_READ}`), "");
    expect(await released(AFTER_READ)).toBe("go");
    const patched = await pending;
    expect(patched.status, patched.text.slice(0, 200)).toBe(204);
    const cmd = await cmdPending;
    expect(cmd.status, cmd.text.slice(0, 200)).toBe(200);
    const after = await rowIn(agent.id);
    expect(after?.status, "the command's status after the PATCH").toBe("deactivated");
    expect(after?.runtime, "the PATCH's own field").toBe("patched-runtime");
  }, 60_000);

  test("order 2: the command holds after its read and the PATCH waits unadmitted, then decides on the committed row", async () => {
    const agent = mkAgent("verb-order2");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(COMMAND_AFTER_READ);
    clearPoint(ARRIVED);
    clearPoint(ADMITTED);
    armPoint(COMMAND_AFTER_READ);
    const cmdPending = command(agent.id);
    expect(await waitFor(marker(`paused.${COMMAND_AFTER_READ}`), 20_000), "the command never paused after its read").not.toBeNull();
    armPoint(ARRIVED);
    const pending = patch(path, { runtime: "waited-runtime" }, agent);
    expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the PATCH never reached the key").not.toBeNull();
    armPoint(ADMITTED);
    writeFileSync(marker(`go.${ARRIVED}`), "");
    expect(await released(ARRIVED)).toBe("go");
    expect(await notAdmitted(ADMITTED, 400), "the PATCH was admitted during the command's hold").toBe(true);
    writeFileSync(marker(`go.${COMMAND_AFTER_READ}`), "");
    const cmd = await cmdPending;
    expect(cmd.status, cmd.text.slice(0, 200)).toBe(200);
    const patched = await pending;
    expect(patched.status, patched.text.slice(0, 200)).toBe(204);
    const after = await rowIn(agent.id);
    expect(after?.status, "the command's deactivation stands").toBe("deactivated");
    expect(after?.runtime, "the PATCH waited and then stored its field").toBe("waited-runtime");
  }, 60_000);
});

describe("the guard at the staged commit — writers that do not take the key", () => {
  test("a write started later and committed before the staged commit answers 409 stored_row_changed and stands", async () => {
    const agent = mkAgent("verb-later");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(BEFORE_COMMIT);
    armPoint(BEFORE_COMMIT);
    const pending = patch(path, { runtime: "our-runtime" }, agent);
    expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), "the PATCH never reached its staged commit").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, displayName: "theirs" }] });
    writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
    const after = await rowIn(agent.id);
    expect(after?.displayName, "the later write stands").toBe("theirs");
    expect(after?.runtime, "our field was not written").toBe("stored-runtime");
  }, 60_000);

  test("a delete that commits before the staged commit answers 409 and the row stays absent", async () => {
    const agent = mkAgent("verb-deleted");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(BEFORE_COMMIT);
    armPoint(BEFORE_COMMIT);
    const pending = patch(path, { runtime: "our-runtime" }, agent);
    expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), "the PATCH never reached its staged commit").not.toBeNull();
    await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [agent.id] });
    writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
    expect(await rowIn(agent.id), "the PATCH created the deleted row again").toBeNull();
  }, 60_000);

  test("a write started earlier and committed before the staged commit answers 409 and stands", async () => {
    const agent = mkAgent("verb-earlier");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(BEFORE_COMMIT);
    let holdAnswer: unknown = "pending";
    const held = run({ op: "hold-update", id: agent.id, fields: { displayName: "theirs" } }).then((r) => { holdAnswer = r; return r; }, (e) => { holdAnswer = String(e); return null; });
    const staged = await waitFor(join(holdDir, `staged.${agent.id}`), 10_000);
    expect(staged, `the earlier writer never staged its update (answer ${JSON.stringify(holdAnswer)})`).not.toBeNull();
    armPoint(BEFORE_COMMIT);
    const pending = patch(path, { runtime: "our-runtime" }, agent);
    expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), "the PATCH never reached its staged commit").not.toBeNull();
    writeFileSync(join(holdDir, `go.${agent.id}`), "");
    await held;
    writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
    const after = await rowIn(agent.id);
    expect(after?.displayName, "the older-started write stands").toBe("theirs");
    expect(after?.runtime, "our field was not written").toBe("stored-runtime");
  }, 60_000);

  test("an earlier-started role removal that leaves the row's version unchanged answers 409 and stands", async () => {
    const agent = mkAgent("verb-same-version");
    await seed(agent, { role: "admin", admin: true });
    const path = `/Agent/${agent.id}`;
    clearPoint(AFTER_READ);
    const held = run({ op: "hold-update", id: agent.id, fields: { role: "agent", admin: false } });
    expect(await waitFor(join(holdDir, `staged.${agent.id}`), 10_000), "the earlier writer never staged its update").not.toBeNull();
    // A later write of another field: the removal below merges under its version.
    expect((await patch(path, { displayName: "first" }, agent)).status).toBe(204);
    const { version } = await run({ op: "version", id: agent.id });
    armPoint(AFTER_READ);
    const pending = patch(path, { role: "admin", runtime: "our-runtime" }, agent);
    expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
    writeFileSync(join(holdDir, `go.${agent.id}`), "");
    expect(await held).toEqual({ done: true });
    expect((await rowIn(agent.id))?.role, "the removal was committed").toBe("agent");
    expect(await run({ op: "version", id: agent.id }), "the removal left the version as it was").toEqual({ version });
    writeFileSync(marker(`go.${AFTER_READ}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
    const after = await rowIn(agent.id);
    expect(after?.role, "the removal stands").toBe("agent");
    expect(after?.admin).toBe(false);
    expect(after?.runtime, "our field was not written").toBe("stored-runtime");
  }, 60_000);

  test("a deletion or a new row that commits after the read under the key answers 409 and stands", async () => {
    const admin = mkAgent("verb-del-admin");
    await seed(admin, { role: "admin", admin: true });
    // [stored when the PATCH reads, stored again after the deletion]
    for (const [present, again] of [[true, false], [true, true], [false, false]]) {
      const agent = mkAgent("verb-del");
      if (present) await seed(agent);
      clearPoint(AFTER_READ);
      armPoint(AFTER_READ);
      const pending = patch(`/Agent/${agent.id}`, { runtime: "our-runtime" }, admin);
      expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
      if (!present) await seed(agent);
      await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [agent.id] });
      if (again) await seed(agent, { displayName: "stored-again" });
      const before = await rowIn(agent.id);
      writeFileSync(marker(`go.${AFTER_READ}`), "");
      const res = await pending;
      expect(res.status, `present ${present}, again ${again}: ${res.text.slice(0, 300)}`).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      expect(await rowIn(agent.id), "what the other writer left stands").toEqual(before);
      expect(await run({ op: "fenced", id: agent.id })).toEqual({ fenced: false });
    }
  }, 60_000);

  test("an earlier-started writer that stores the same values, or stores and deletes the row, after the read answers 409", async () => {
    const admin = mkAgent("verb-early-admin");
    await seed(admin, { role: "admin", admin: true });
    for (const present of [true, false]) {
      const agent = mkAgent("verb-early");
      if (present) await seed(agent);
      const before = await rowIn(agent.id);
      // Only the entry's version tells either change from the entry that was read.
      const held = run({ op: "hold-update", id: agent.id, ...(present
        ? { fields: { runtime: "stored-runtime" } }
        : { record: { id: agent.id, name: agent.id, publicKey: agent.publicKey, createdAt: "2026-01-02T03:04:05.000Z" } }) });
      expect(await waitFor(join(holdDir, `staged.${agent.id}`), 10_000), "the earlier writer never staged its write").not.toBeNull();
      const basis = await run({ op: "version", id: agent.id });
      clearPoint(AFTER_READ);
      armPoint(AFTER_READ);
      const pending = patch(`/Agent/${agent.id}`, { displayName: "ours" }, admin);
      expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
      writeFileSync(join(holdDir, `go.${agent.id}`), "");
      expect(await held).toEqual({ done: true });
      expect(await rowIn(agent.id), "the values are the ones that were read").toEqual(before);
      expect(await run({ op: "version", id: agent.id }), "the version is not").not.toEqual(basis);
      writeFileSync(marker(`go.${AFTER_READ}`), "");
      const res = await pending;
      expect(res.status, `present ${present}: ${res.text.slice(0, 300)}`).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      expect(await rowIn(agent.id), "nothing was stored").toEqual(before);
    }
  }, 60_000);

  test("an administrator's PATCH of an id deleted before the read stores the row", async () => {
    const admin = mkAgent("verb-again-admin");
    await seed(admin, { role: "admin", admin: true });
    const agent = mkAgent("verb-again");
    await seed(agent);
    await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [agent.id] });
    expect((await run({ op: "version", id: agent.id })).version, "the deletion left an entry").not.toBeNull();
    const res = await patch(`/Agent/${agent.id}`, { name: agent.id, runtime: "again" }, admin);
    expect(res.status, res.text.slice(0, 300)).toBe(204);
    expect(await rowIn(agent.id)).toMatchObject({ name: agent.id, runtime: "again" });
  }, 60_000);

  test("If-Match: *: a role removal that commits after the read under the key answers 409 and stands", async () => {
    const agent = mkAgent("verb-ifmatch-any");
    await seed(agent, { role: "admin", admin: true });
    clearPoint(AFTER_READ);
    armPoint(AFTER_READ);
    const pending = patch(`/Agent/${agent.id}`, { role: "admin", runtime: "our-runtime" }, agent, { "If-Match": "*" });
    expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, role: "agent", admin: false }] });
    writeFileSync(marker(`go.${AFTER_READ}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
    const after = await rowIn(agent.id);
    expect(after?.role, "the removal stands").toBe("agent");
    expect(after?.runtime, "our field was not written").toBe("stored-runtime");
  }, 60_000);
});

describe("the fresh row and the caller's own authority under the key", () => {
  test("a removed administrator's own PATCH is refused 403 and its role stays removed", async () => {
    const agent = mkAgent("verb-demoted");
    await seed(agent, { role: "admin", admin: true });
    const path = `/Agent/${agent.id}`;
    clearPoint(PATCH_PRE);
    armPoint(PATCH_PRE);
    const pending = patch(path, { role: "admin", runtime: "patched-runtime" }, agent);
    expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, role: "agent", admin: false }] });
    writeFileSync(marker(`go.${PATCH_PRE}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(403);
    expect(res.text).toContain("only admin principals can change a principal's admin status");
    const after = await rowIn(agent.id);
    expect(after?.role, "the removal stands").toBe("agent");
    expect(after?.runtime, "the body's other field was not written").toBe("stored-runtime");
  }, 60_000);

  test("an administrator deactivated while its own PATCH waits cannot write its status back, and its other fields are stored", async () => {
    for (const [body, status, runtime] of [
      [{ status: "active", runtime: "patched-runtime" }, 403, "stored-runtime"],
      [{ runtime: "patched-runtime" }, 204, "patched-runtime"],
    ] as const) {
      const agent = mkAgent("verb-deactivated");
      await seed(agent, { role: "admin", admin: true });
      clearPoint(PATCH_PRE);
      armPoint(PATCH_PRE);
      const pending = patch(`/Agent/${agent.id}`, body, agent);
      expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
      expect((await command(agent.id)).status).toBe(200);
      writeFileSync(marker(`go.${PATCH_PRE}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(status);
      const after = await rowIn(agent.id);
      expect(after?.status, "the deactivation stands").toBe("deactivated");
      expect(after?.role).toBe("admin");
      expect(after?.runtime).toBe(runtime);
    }
  }, 60_000);

  test("a removed administrator whose row is gone is refused 404 and creates no row", async () => {
    const agent = mkAgent("verb-gone");
    await seed(agent, { role: "admin", admin: true });
    const path = `/Agent/${agent.id}`;
    clearPoint(PATCH_PRE);
    armPoint(PATCH_PRE);
    const pending = patch(path, { runtime: "patched-runtime" }, agent);
    expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
    await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [agent.id] });
    writeFileSync(marker(`go.${PATCH_PRE}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(404);
    expect(res.text).toContain("not found: PATCH updates an existing Agent row");
    expect(await rowIn(agent.id), "the refused PATCH created the row again").toBeNull();
  }, 60_000);

  test("the merge and the kind check use the row read under the key, and createdAt and publicKey are kept", async () => {
    const admin = mkAgent("verb-fresh-admin");
    await seed(admin, { role: "admin", admin: true });
    for (const [change, body, status] of [
      [{ role: "researcher" }, { admin: false, publicKey: "body-key", createdAt: "1999-01-01T00:00:00.000Z", runtime: "ours" }, 204],
      [{ kind: "surface" }, { runtime: "ours" }, 403],
      [{}, { kind: "no-such-kind", runtime: "ours" }, 400],
    ] as const) {
      const agent = mkAgent("verb-fresh");
      await seed(agent);
      clearPoint(PATCH_PRE);
      armPoint(PATCH_PRE);
      const pending = patch(`/Agent/${agent.id}`, body, admin);
      expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
      await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, ...change }] });
      writeFileSync(marker(`go.${PATCH_PRE}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(status);
      const after = await rowIn(agent.id);
      expect(after).toMatchObject(Object.assign({ role: "agent", admin: false }, change, { publicKey: agent.publicKey, createdAt: "2026-01-02T03:04:05.000Z" }));
      expect(after?.runtime).toBe(status === 204 ? "ours" : "stored-runtime");
    }
  }, 60_000);

  test("an administrator's PATCH with admin: false alone, waiting while the agent is promoted, is refused 400 and the promotion stands", async () => {
    const admin = mkAgent("verb-mismatch-admin");
    await seed(admin, { role: "admin", admin: true });
    const agent = mkAgent("verb-mismatch");
    await seed(agent);
    clearPoint(PATCH_PRE);
    armPoint(PATCH_PRE);
    const pending = patch(`/Agent/${agent.id}`, { admin: false, runtime: "ours" }, admin);
    expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, role: "admin", admin: true }] });
    const promoted = await rowIn(agent.id);
    writeFileSync(marker(`go.${PATCH_PRE}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(400);
    expect(JSON.parse(res.text).error).toBe("agent_role_mismatch");
    expect(promoted?.role).toBe("admin");
    expect(await rowIn(agent.id), "the row as the promotion left it").toEqual(promoted);
  }, 60_000);

  test("a trusted internal PATCH: admin: false alone on an admin role is refused 400, and another role ends it", async () => {
    const agent = mkAgent("verb-internal-role");
    await seed(agent, { role: "admin", admin: true });
    const before = await rowIn(agent.id);
    expect(await run({ op: "internal", id: agent.id, data: { admin: false, runtime: "ours" } })).toEqual({ refused: 400, error: "agent_role_mismatch" });
    expect(before?.role).toBe("admin");
    expect(await rowIn(agent.id), "nothing was stored").toEqual(before);
    expect(await run({ op: "internal", id: agent.id, data: { role: "researcher" } })).toEqual({ refused: null });
    expect(await rowIn(agent.id)).toMatchObject({ role: "researcher", admin: false });
  }, 60_000);

  test("a grant that commits while a non-administrator waits adds no rights: role plus admin:false is refused 403", async () => {
    const agent = mkAgent("verb-grant");
    await seed(agent);
    const path = `/Agent/${agent.id}`;
    clearPoint(PATCH_PRE);
    armPoint(PATCH_PRE);
    const pending = patch(path, { role: "agent", admin: false }, agent);
    expect(await waitFor(marker(`paused.${PATCH_PRE}`), 20_000), "the PATCH never paused before the key").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: agent.id, role: "admin", admin: true }] });
    writeFileSync(marker(`go.${PATCH_PRE}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(403);
    const after = await rowIn(agent.id);
    expect(after?.role, "the grant stands").toBe("admin");
    expect(after?.admin).toBe(true);
  }, 60_000);
});

describe("the answers the ordinary PATCH adds", () => {
  test("a fenced id refuses an agent's PATCH 503 write_outcome_unknown and admits an administrator's status PATCH", async () => {
    const agent = mkAgent("verb-fenced");
    await seed(agent);
    await run({ op: "mark", id: agent.id });
    try {
      const refused = await patch(`/Agent/${agent.id}`, { runtime: "fenced-runtime" }, agent);
      expect(refused.status).toBe(503);
      expect(JSON.parse(refused.text)).toEqual({ error: "write_outcome_unknown" });
      const wrongId = await patch(`/Agent/${agent.id}`, { id: "someone-else" }, agent);
      expect(wrongId.status, "a wrong body id is refused before the lock").toBe(400);
      expect(await run({ op: "internal", id: agent.id, data: { status: "deactivated" } }), "a trusted internal status PATCH has no exemption")
        .toEqual({ refused: 503, error: "write_outcome_unknown" });
      expect((await rowIn(agent.id))?.status).toBe("active");
      const admin = mkAgent("verb-admin");
      await seed(admin, { role: "admin", admin: true });
      const other = await patch(`/Agent/${agent.id}`, { runtime: "fenced-runtime" }, admin);
      expect(other.status, "an administrator's PATCH without status is refused too").toBe(503);
      expect(JSON.parse(other.text)).toEqual({ error: "write_outcome_unknown" });
      const admitted = await patch(`/Agent/${agent.id}`, { status: "deactivated" }, admin);
      expect(admitted.status, admitted.text.slice(0, 200)).toBe(204);
      expect((await rowIn(agent.id))?.status, "the administrator's status was stored").toBe("deactivated");
    } finally {
      await run({ op: "clear", id: agent.id });
    }
  }, 60_000);

  test("a non-administrator's PATCH of an absent id that is not its own never takes that id's lock", async () => {
    const agent = mkAgent("verb-stranger");
    await seed(agent);
    const deleted = mkAgent("verb-absent-fenced");
    await seed(deleted);
    await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [deleted.id] });
    const never = mkAgent("verb-absent-waited").id;
    await run({ op: "mark", id: deleted.id });
    clearPoint(ARRIVED);
    armPoint(ARRIVED);
    const waiting = command(never);
    try {
      expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the command never reached the key").not.toBeNull();
      for (const id of [deleted.id, never]) {
        // Over REST, allowCreate() answers before the handler; in process, the handler does.
        const rest = await patch(`/Agent/${id}`, { runtime: "x" }, agent);
        expect(rest.status, rest.text.slice(0, 200)).toBe(403);
        expect(JSON.parse(rest.text).code).toBe("AccessViolation");
        for (const [data, status, error] of [
          [{ runtime: "x" }, 404, "not found: PATCH updates an existing Agent row"],
          [{ kind: "no-such-kind" }, 400, "invalid_agent_kind"],
          [{ id: "someone-else" }, 400, "id_target_mismatch"],
        ] as const) {
          const inProcess = await run({ op: "internal", id, as: agent.id, data });
          expect(inProcess.refused, JSON.stringify(inProcess)).toBe(status);
          expect(inProcess.error).toContain(error);
        }
        expect(await rowIn(id)).toBeNull();
      }
    } finally {
      writeFileSync(marker(`go.${ARRIVED}`), "");
      expect((await waiting).status, "the command found no row").toBe(404);
      await run({ op: "clear", id: deleted.id });
    }
  }, 60_000);

  test("a hold that expires under the key answers 503 agent_busy and leaves the row unchanged", async () => {
    const agent = mkAgent("verb-expired");
    await seed(agent);
    clearPoint(AFTER_READ);
    armPoint(AFTER_READ);
    const pending = patch(`/Agent/${agent.id}`, { runtime: "late-runtime" }, agent);
    expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PATCH never paused under the key").not.toBeNull();
    // Past AGENT_LOCK_HOLD_LIMIT_MS: the hold-limit signal fires while the pause is open.
    await new Promise((r) => setTimeout(r, 1700));
    writeFileSync(marker(`go.${AFTER_READ}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 200)).toBe(503);
    expect(JSON.parse(res.text)).toEqual({ error: "agent_busy" });
    expect((await rowIn(agent.id))?.runtime, "the expired hold wrote nothing").toBe("stored-runtime");
  }, 60_000);

  test("a hold that expires with the write staged answers 503 agent_busy and leaves the row unchanged", async () => {
    const agent = mkAgent("verb-expired-staged");
    await seed(agent);
    clearPoint(BEFORE_COMMIT);
    armPoint(BEFORE_COMMIT);
    const pending = patch(`/Agent/${agent.id}`, { runtime: "late-runtime" }, agent);
    expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), "the PATCH never reached its staged commit").not.toBeNull();
    await new Promise((r) => setTimeout(r, 1700));
    writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 200)).toBe(503);
    expect(JSON.parse(res.text)).toEqual({ error: "agent_busy" });
    expect((await rowIn(agent.id))?.runtime, "the discarded write is not stored").toBe("stored-runtime");
    expect(await run({ op: "fenced", id: agent.id }), "a discarded write is a known outcome").toEqual({ fenced: false });
  }, 60_000);

  test("a row stored at a version ahead of the write's answers 409 and stays as it is, without a fence", async () => {
    for (const whole of [true, false]) {
      const agent = mkAgent("verb-ahead");
      await seed(agent);
      await run({ op: "ahead", id: agent.id, whole });
      const before = await rowIn(agent.id);
      const res = await patch(`/Agent/${agent.id}`, { displayName: "ours" }, agent);
      expect(res.status, res.text.slice(0, 200)).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      expect(await rowIn(agent.id), "nothing was stored").toEqual(before);
      expect(await run({ op: "fenced", id: agent.id })).toEqual({ fenced: false });
    }
  }, 60_000);

  test("a failed read of the stored row answers 500 stored_row_lookup_failed and stores nothing", async () => {
    for (const source of ["table", "store"]) {
      const agent = mkAgent("verb-read-fails");
      await seed(agent);
      const res = await fetch(`${harper.httpURL}/AgentVerbHold3489`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuth() },
        body: JSON.stringify({ op: "read-fails", id: agent.id, source }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      expect(res.status, text.slice(0, 300)).toBe(500);
      expect(JSON.parse(text)).toEqual({ error: "stored_row_lookup_failed", message: "the existing record could not be read, so the write was refused" });
      expect((await rowIn(agent.id))?.runtime, "nothing was stored").toBe("stored-runtime");
      expect(await run({ op: "fenced", id: agent.id })).toEqual({ fenced: false });
    }
  }, 30_000);

  test("while an administrator waits, an agent's PATCH answers agent_busy and a trusted internal PATCH is stored", async () => {
    const agent = mkAgent("verb-priority");
    await seed(agent);
    clearPoint(ARRIVED);
    armPoint(ARRIVED);
    const waiting = command(agent.id);
    expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the command never reached the key").not.toBeNull();
    try {
      const own = await patch(`/Agent/${agent.id}`, { runtime: "own-runtime" }, agent);
      expect(own.status, own.text.slice(0, 200)).toBe(503);
      expect(JSON.parse(own.text)).toEqual({ error: "agent_busy" });
      expect(await run({ op: "internal", id: agent.id, data: { runtime: "internal-runtime" } })).toEqual({ refused: null });
      expect((await rowIn(agent.id))?.runtime).toBe("internal-runtime");
    } finally {
      writeFileSync(marker(`go.${ARRIVED}`), "");
      expect((await waiting).status).toBe(200);
    }
  }, 60_000);

  test("a verb called inside a section of the same context throws instead of waiting for itself", async () => {
    const agent = mkAgent("verb-nested");
    await seed(agent);
    const res = await fetch(`${harper.httpURL}/AgentVerbHold3489`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ op: "nested", id: agent.id }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(500);
    expect(text).toContain("a section is already open on this context");
    expect((await rowIn(agent.id))?.runtime, "the nested call wrote nothing").toBe("stored-runtime");
  }, 30_000);

  test("a verb that stages two writes, or a write of another row, is refused and stores nothing", async () => {
    for (const pick of [(own: string) => [own, own], (_own: string, other: string) => [other], (own: string, other: string) => [own, other]]) {
      const agent = mkAgent("verb-stage");
      await seed(agent);
      const elsewhere = `${agent.id}-other`;
      const rows = pick(agent.id, elsewhere);
      const res = await fetch(`${harper.httpURL}/AgentVerbHold3489`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuth() },
        body: JSON.stringify({ op: "stage", id: agent.id, rows }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      expect(res.status, text.slice(0, 300)).toBe(500);
      expect(text).toContain(`expected one staged Agent operation, for id ${agent.id}; found ${rows.length} (${rows.join(", ")})`);
      expect((await rowIn(agent.id))?.runtime, "nothing was stored").toBe("stored-runtime");
      expect(await rowIn(elsewhere), "no other row was stored").toBeNull();
    }
  }, 30_000);

  test("a Basic administrator's PATCH of the row with its own name is not decided by that row's role", async () => {
    const named = { ...mkAgent("unused"), id: String(harper.admin.username) };
    await seed(named);
    try {
      const res = await fetch(`${harper.httpURL}/Agent/${named.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: adminAuth() },
        body: JSON.stringify({ role: "admin" }),
        signal: AbortSignal.timeout(20_000),
      });
      expect(res.status, (await res.text()).slice(0, 200)).toBe(204);
      expect((await rowIn(named.id))?.role).toBe("admin");
    } finally {
      await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [named.id] });
    }
  }, 30_000);

  test("PATCH /Agent/ by an administrator is refused 400 agent_patch_requires_id and changes no row", async () => {
    const admin = mkAgent("verb-admin-noid");
    await seed(admin, { role: "admin", admin: true });
    const before = await rowIn(admin.id);
    const res = await fetch(`${harper.httpURL}/Agent/`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: header(admin, "PATCH", "/Agent/") },
      body: JSON.stringify({ status: "deactivated" }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    expect(res.status, text.slice(0, 200)).toBe(400);
    expect(JSON.parse(text).error).toBe("agent_patch_requires_id");
    expect(await rowIn(admin.id)).toEqual(before);
  }, 30_000);

  test("an empty PATCH body answers 204 and keeps the stored runtime and status", async () => {
    const agent = mkAgent("verb-empty");
    await seed(agent);
    const res = await patch(`/Agent/${agent.id}`, {}, agent);
    expect(res.status, res.text.slice(0, 200)).toBe(204);
    const after = await rowIn(agent.id);
    expect(after?.runtime).toBe("stored-runtime");
    expect(after?.status).toBe("active");
    expect(typeof after?.updatedAt).toBe("string");
  }, 30_000);

  test("If-Match: a stale precondition stores nothing where the write checks it, and the PATCH applies where the header is ignored", async () => {
    const agent = mkAgent("verb-ifmatch");
    await seed(agent);
    const res = await patch(`/Agent/${agent.id}`, { runtime: "if-match-runtime" }, agent, { "If-Match": '"1"' });
    if (HARPER_VERSION === "5.3.6") {
      expect(res.status, res.text.slice(0, 200)).toBe(204);
      expect((await rowIn(agent.id))?.runtime, "the header is ignored").toBe("if-match-runtime");
    } else {
      expect(res.status, res.text.slice(0, 200)).toBe(412);
      expect((await rowIn(agent.id))?.runtime, "a refused precondition wrote nothing").toBe("stored-runtime");
    }
  }, 30_000);
});

// ---- slice 3 part 2: PUT, the home stamp and the write-back under the key ----

const INSTANCE_ID = "inst-verb-3489";
/** Each of the three verbs: its own field, the value it stores, and its success status. */
const THREE_VERBS = [
  { name: "PUT", field: "runtime", value: "verb-runtime", status: 204 },
  { name: "home stamp", field: "originatorInstanceId", value: INSTANCE_ID, status: 200 },
  { name: "write-back", field: "displayName", value: "written-back", status: 200 },
] as const;
type VerbName = (typeof THREE_VERBS)[number]["name"];

async function sendVerb(verb: VerbName, id: string, caller: TestAgent, extra: Record<string, unknown> = {}): Promise<{ status: number; text: string }> {
  const path = `/Agent/${id}`;
  if (verb === "PUT") {
    const res = await fetch(`${harper.httpURL}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: header(caller, "PUT", path) },
      body: JSON.stringify({ id, name: id, kind: "agent", status: "active", runtime: "verb-runtime", ...extra }),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, text: await res.text() };
  }
  const control = verb === "home stamp" ? { flairStampHome: true } : { flairPrincipalWriteBack: true, displayName: "written-back" };
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: header(caller, "PATCH", path) },
    body: JSON.stringify({ id, ...control, ...extra }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

async function putList(records: unknown[], caller: TestAgent): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}/Agent/`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: header(caller, "PUT", "/Agent/") },
    body: JSON.stringify(records),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

/** Leave exactly one Instance row, so the home stamp has a canonical id to write. */
async function seedInstance(): Promise<void> {
  const existing = await adminOp({ operation: "sql", sql: "SELECT id FROM flair.Instance" });
  for (const row of Array.isArray(existing) ? existing : []) {
    if (row?.id) await adminOp({ operation: "delete", database: "flair", table: "Instance", ids: [row.id] });
  }
  await adminOp({
    operation: "insert", database: "flair", table: "Instance",
    records: [{ id: INSTANCE_ID, role: "hub", publicKey: `pub-${INSTANCE_ID}`, createdAt: new Date().toISOString() }],
  });
}

async function dropInstance(): Promise<void> {
  const existing = await adminOp({ operation: "sql", sql: "SELECT id FROM flair.Instance" });
  for (const row of Array.isArray(existing) ? existing : []) {
    if (row?.id) await adminOp({ operation: "delete", database: "flair", table: "Instance", ids: [row.id] });
  }
}

async function adminAgent(prefix: string, extra: Record<string, unknown> = {}): Promise<TestAgent> {
  const admin = mkAgent(prefix);
  await seed(admin, { role: "admin", admin: true, displayName: "stored", ...extra });
  return admin;
}

describe("slice 3 part 2 — one id: each of the three verbs and an administrator's status command", () => {
  beforeAll(async () => { await seedInstance(); }, 60_000);
  afterAll(async () => { await dropInstance(); }, 60_000);

  for (const verb of THREE_VERBS) {
    test(`order 1: the ${verb.name} holds after its read and the command waits unadmitted, then both stand`, async () => {
      const admin = await adminAgent("verb2-order1");
      clearPoint(AFTER_READ);
      clearPoint(ARRIVED);
      clearPoint(ADMITTED);
      armPoint(AFTER_READ);
      const pending = sendVerb(verb.name, admin.id, admin);
      expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), `the ${verb.name} never paused under the key`).not.toBeNull();
      armPoint(ARRIVED);
      const cmdPending = command(admin.id);
      expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the command never reached the key").not.toBeNull();
      writeFileSync(marker(`go.${ARRIVED}`), "");
      expect(await notAdmitted(ADMITTED, 400), "the command was admitted while the verb held the key").toBe(true);
      writeFileSync(marker(`go.${AFTER_READ}`), "");
      expect(await released(AFTER_READ)).toBe("go");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(verb.status);
      expect((await cmdPending).status).toBe(200);
      const after = await rowIn(admin.id);
      expect(after?.status, "the command's status").toBe("deactivated");
      expect(after?.[verb.field], `the ${verb.name}'s own field`).toBe(verb.value);
    }, 60_000);

    test(`order 2: the command holds after its read and the ${verb.name} waits unadmitted, then decides on the committed row`, async () => {
      const admin = await adminAgent("verb2-order2");
      const target = mkAgent("verb2-order2-target");
      await seed(target, { displayName: "stored" });
      clearPoint(COMMAND_AFTER_READ);
      clearPoint(ARRIVED);
      clearPoint(ADMITTED);
      armPoint(COMMAND_AFTER_READ);
      const cmdPending = command(target.id);
      expect(await waitFor(marker(`paused.${COMMAND_AFTER_READ}`), 20_000), "the command never paused after its read").not.toBeNull();
      armPoint(ARRIVED);
      const pending = sendVerb(verb.name, target.id, admin);
      expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), `the ${verb.name} never reached the key`).not.toBeNull();
      writeFileSync(marker(`go.${ARRIVED}`), "");
      expect(await notAdmitted(ADMITTED, 400), `the ${verb.name} was admitted during the command's hold`).toBe(true);
      writeFileSync(marker(`go.${COMMAND_AFTER_READ}`), "");
      const cmd = await cmdPending;
      expect(cmd.status, cmd.text.slice(0, 200)).toBe(200);
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(verb.status);
      const after = await rowIn(target.id);
      // A PUT's body sets the row's status; the two merging verbs keep the command's.
      expect(after?.status, "the status after both writes").toBe(verb.name === "PUT" ? "active" : "deactivated");
      expect(after?.[verb.field], `the ${verb.name}'s own field`).toBe(verb.value);
      expect(Date.parse(after?.updatedAt), `the ${verb.name} moved updatedAt back`).toBeGreaterThanOrEqual(Date.parse(JSON.parse(cmd.text).stored.updatedAt));
    }, 60_000);

    test(`${verb.name}: an administrator's request takes the key while an administrator's command waits for it`, async () => {
      const admin = await adminAgent("verb2-priority");
      const target = mkAgent("verb2-priority-target");
      await seed(target, { displayName: "stored" });
      clearPoint(ARRIVED);
      armPoint(ARRIVED);
      const waiting = command(target.id);
      expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the command never reached the key").not.toBeNull();
      try {
        const res = await sendVerb(verb.name, target.id, admin);
        expect(res.status, res.text.slice(0, 300)).toBe(verb.status);
        expect((await rowIn(target.id))?.[verb.field]).toBe(verb.value);
      } finally {
        writeFileSync(marker(`go.${ARRIVED}`), "");
        expect((await waiting).status).toBe(200);
      }
    }, 60_000);
  }

  test("a deletion that commits while a PUT waits: its 404 is returned, not thrown, and the row stays absent", async () => {
    const target = mkAgent("verb2-put-gone");
    await seed(target);
    clearPoint(ARRIVED);
    armPoint(ARRIVED);
    const pending = run({ op: "internal-put", id: target.id, data: { id: target.id, name: target.id } });
    expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the PUT never reached the key").not.toBeNull();
    await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [target.id] });
    writeFileSync(marker(`go.${ARRIVED}`), "");
    expect(await pending).toMatchObject({ refused: 404, thrown: false, error: "agent_put_requires_existing" });
    expect(await rowIn(target.id)).toBeNull();
  }, 60_000);

  test("a home, a foreign home or a deletion that commits while the home stamp or the write-back waits is what it decides on", async () => {
    const admin = await adminAgent("verb2-fresh-admin");
    for (const [verb, change, status, answer] of [
      ["home stamp", { originatorInstanceId: "inst-other" }, 200, { stamped: false }],
      ["home stamp", null, 404, { error: "agent_home_stamp_no_row" }],
      ["write-back", { originatorInstanceId: "inst-other" }, 409, { error: "originator_instance_immutable" }],
      ["write-back", null, 404, { error: "agent_principal_write_back_no_row" }],
    ] as const) {
      const target = mkAgent("verb2-fresh");
      await seed(target, { displayName: "stored" });
      clearPoint(ARRIVED);
      armPoint(ARRIVED);
      const pending = sendVerb(verb, target.id, admin);
      expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), `the ${verb} never reached the key`).not.toBeNull();
      if (change) await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: target.id, ...change }] });
      else await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [target.id] });
      const before = await rowIn(target.id);
      writeFileSync(marker(`go.${ARRIVED}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(status);
      expect(JSON.parse(res.text)).toMatchObject(answer);
      expect(await rowIn(target.id), "what the other writer left stands").toEqual(before);
    }
  }, 60_000);

  test("a home stamp that waits stamps the instance id stored when it decides, and refuses when none is stored", async () => {
    const admin = await adminAgent("verb2-instance-admin");
    try {
      for (const next of ["inst-verb-3489-next", null]) {
        await seedInstance();
        const target = mkAgent("verb2-instance");
        await seed(target, { displayName: "stored" });
        clearPoint(ARRIVED);
        armPoint(ARRIVED);
        const pending = sendVerb("home stamp", target.id, admin);
        expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), "the home stamp never reached the key").not.toBeNull();
        await dropInstance();
        if (next) {
          await adminOp({
            operation: "insert", database: "flair", table: "Instance",
            records: [{ id: next, role: "hub", publicKey: `pub-${next}`, createdAt: new Date().toISOString() }],
          });
        }
        writeFileSync(marker(`go.${ARRIVED}`), "");
        const res = await pending;
        expect(res.status, res.text.slice(0, 300)).toBe(next ? 200 : 409);
        expect(JSON.parse(res.text)).toMatchObject(next ? { stamped: true } : { error: "agent_home_stamp_no_instance" });
        expect((await rowIn(target.id))?.originatorInstanceId ?? null, "the stored home").toBe(next);
      }
    } finally {
      await seedInstance();
    }
  }, 60_000);
});

describe("slice 3 part 2 — the staged commit: writers that do not take the key", () => {
  beforeAll(async () => { await seedInstance(); }, 60_000);
  afterAll(async () => { await dropInstance(); }, 60_000);

  for (const verb of THREE_VERBS) {
    test(`${verb.name}: a later-started update committed before the staged commit answers 409 and stands`, async () => {
      const admin = await adminAgent("verb2-later");
      clearPoint(BEFORE_COMMIT);
      armPoint(BEFORE_COMMIT);
      const pending = sendVerb(verb.name, admin.id, admin);
      expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), `the ${verb.name} never reached its staged commit`).not.toBeNull();
      await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: admin.id, displayName: "theirs" }] });
      writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      const after = await rowIn(admin.id);
      expect(after?.displayName, "the later write stands").toBe("theirs");
      expect(after?.[verb.field], `the ${verb.name}'s own field was not written`).not.toEqual(verb.value);
    }, 60_000);

    test(`${verb.name}: an earlier-started update committed before the staged commit answers 409 and stands`, async () => {
      const admin = await adminAgent("verb2-earlier");
      clearPoint(BEFORE_COMMIT);
      let holdAnswer: unknown = "pending";
      const held = run({ op: "hold-update", id: admin.id, fields: { displayName: "theirs" } })
        .then((r) => { holdAnswer = r; return r; }, (e) => { holdAnswer = String(e); return null; });
      expect(await waitFor(join(holdDir, `staged.${admin.id}`), 10_000), `the earlier writer never staged its update (answer ${JSON.stringify(holdAnswer)})`).not.toBeNull();
      armPoint(BEFORE_COMMIT);
      const pending = sendVerb(verb.name, admin.id, admin);
      expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), `the ${verb.name} never reached its staged commit`).not.toBeNull();
      writeFileSync(join(holdDir, `go.${admin.id}`), "");
      await held;
      writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      const after = await rowIn(admin.id);
      expect(after?.displayName, "the older-started write stands").toBe("theirs");
      expect(after?.[verb.field], `the ${verb.name}'s own field was not written`).not.toEqual(verb.value);
    }, 60_000);

    test(`${verb.name}: a delete committed before the staged commit answers 409 and the row stays absent`, async () => {
      const admin = await adminAgent("verb2-deleted");
      clearPoint(BEFORE_COMMIT);
      armPoint(BEFORE_COMMIT);
      const pending = sendVerb(verb.name, admin.id, admin);
      expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), `the ${verb.name} never reached its staged commit`).not.toBeNull();
      await adminOp({ operation: "delete", database: "flair", table: "Agent", ids: [admin.id] });
      writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
      const res = await pending;
      expect(res.status, res.text.slice(0, 300)).toBe(409);
      expect(JSON.parse(res.text)).toEqual({ error: "stored_row_changed" });
      expect(await rowIn(admin.id), `the ${verb.name} re-created the deleted row`).toBeNull();
    }, 60_000);
  }
});

describe("slice 3 part 2 — the caller's own authority under the key", () => {
  beforeAll(async () => { await seedInstance(); }, 60_000);
  afterAll(async () => { await dropInstance(); }, 60_000);

  for (const [verb, error] of [
    ["PUT", "agent_put_admin_only"],
    ["home stamp", "agent_home_stamp_forbidden"],
    ["write-back", "agent_principal_write_back_forbidden"],
  ] as const) {
    for (const [change, record, status] of [
      ["removed", { role: "agent", admin: false }, "agent"],
      ["deactivated", { status: "deactivated" }, "admin"],
    ] as const) {
      test(`${verb}: an administrator ${change} while its own write waits is refused 403 and the change stands`, async () => {
        const admin = await adminAgent("verb2-own");
        clearPoint(ARRIVED);
        armPoint(ARRIVED);
        const pending = sendVerb(verb, admin.id, admin, { role: "admin" });
        expect(await waitFor(marker(`paused.${ARRIVED}`), 20_000), `the ${verb} never reached the key`).not.toBeNull();
        await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: admin.id, ...record }] });
        writeFileSync(marker(`go.${ARRIVED}`), "");
        const res = await pending;
        expect(res.status, res.text.slice(0, 300)).toBe(403);
        expect(JSON.parse(res.text).error).toBe(error);
        const after = await rowIn(admin.id);
        expect(after?.role, "the change stands").toBe(status);
        expect(after?.runtime, "nothing else was stored").toBe("stored-runtime");
        expect(after?.displayName, "nothing else was stored").toBe("stored");
        expect(after?.originatorInstanceId ?? null, "nothing else was stored").toBeNull();
      }, 60_000);
    }
  }
});

describe("slice 3 part 2 — the fence, an expired hold, a list, and a nested call", () => {
  beforeAll(async () => { await seedInstance(); }, 60_000);
  afterAll(async () => { await dropInstance(); }, 60_000);

  for (const verb of THREE_VERBS) {
    test(`${verb.name} on a fenced id: ${verb.name === "PUT" ? "204" : "503 write_outcome_unknown, unchanged"}`, async () => {
      const admin = await adminAgent("verb2-fenced");
      const before = await rowIn(admin.id);
      await run({ op: "mark", id: admin.id });
      try {
        if (verb.name === "PUT") {
          // A trusted internal PUT has the priority, not the fence exemption.
          expect(await run({ op: "internal-put", id: admin.id, data: { id: admin.id, name: admin.id } })).toEqual({ refused: 503, thrown: true, error: "write_outcome_unknown" });
          expect(await rowIn(admin.id), "the refused internal PUT changed the row").toEqual(before);
        }
        const res = await sendVerb(verb.name, admin.id, admin);
        if (verb.name === "PUT") {
          expect(res.status, res.text.slice(0, 300)).toBe(204);
          expect((await rowIn(admin.id))?.runtime).toBe("verb-runtime");
        } else {
          expect(res.status, res.text.slice(0, 300)).toBe(503);
          expect(JSON.parse(res.text)).toEqual({ error: "write_outcome_unknown" });
          expect(await rowIn(admin.id), "the fenced write changed the row").toEqual(before);
        }
      } finally {
        await run({ op: "clear", id: admin.id });
      }
    }, 60_000);
  }

  test("a PUT whose hold expires answers 503 agent_busy and leaves the row unchanged", async () => {
    const admin = await adminAgent("verb2-expired");
    clearPoint(AFTER_READ);
    armPoint(AFTER_READ);
    const pending = sendVerb("PUT", admin.id, admin);
    expect(await waitFor(marker(`paused.${AFTER_READ}`), 20_000), "the PUT never paused under the key").not.toBeNull();
    await new Promise((r) => setTimeout(r, 1700));
    writeFileSync(marker(`go.${AFTER_READ}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 200)).toBe(503);
    expect(JSON.parse(res.text)).toEqual({ error: "agent_busy" });
    expect((await rowIn(admin.id))?.runtime, "the expired hold wrote nothing").toBe("stored-runtime");
  }, 60_000);

  test("PUT /Agent/ with a list stores each valid element", async () => {
    const admin = await adminAgent("verb2-list-ok");
    const a = mkAgent("verb2-list-a");
    const b = mkAgent("verb2-list-b");
    await seed(a, { displayName: "stored" });
    await seed(b, { displayName: "stored" });
    const res = await putList([
      { id: a.id, name: a.id, kind: "agent", displayName: "from-list", runtime: "list-runtime" },
      { id: b.id, name: b.id, kind: "agent", displayName: "from-list", runtime: "list-runtime" },
    ], admin);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    expect((await rowIn(a.id))?.runtime, "the first element was stored").toBe("list-runtime");
    expect((await rowIn(b.id))?.runtime, "the second element was stored").toBe("list-runtime");
  }, 60_000);

  test("PUT /Agent/ with a refused element answers its refusal and stores the other element", async () => {
    const admin = await adminAgent("verb2-list-refused");
    const good = mkAgent("verb2-list-good");
    const bad = mkAgent("verb2-list-bad");
    await seed(good);
    await seed(bad);
    const res = await putList([
      { id: good.id, name: good.id, kind: "agent", displayName: "from-list", runtime: "list-runtime" },
      { id: bad.id, name: bad.id, kind: "no-such-kind", runtime: "list-runtime" },
    ], admin);
    expect(res.status, res.text.slice(0, 300)).toBe(400);
    expect((await rowIn(good.id))?.runtime, "the valid element was not stored").toBe("list-runtime");
    expect((await rowIn(bad.id))?.runtime, "the refused element was stored").toBe("stored-runtime");
  }, 60_000);

  test("PUT /Agent/ with an element without a record, or with an id outside the rule, answers 200 and stores only the other element", async () => {
    const admin = await adminAgent("verb2-list-returned");
    for (const id of [`verb2-list-absent-${randomUUID().slice(0, 8)}`, "outside the rule"]) {
      const good = mkAgent("verb2-list-beside");
      await seed(good);
      const res = await putList([
        { id: good.id, name: good.id, kind: "agent", runtime: "list-runtime" },
        { id, name: id, kind: "agent", runtime: "list-runtime" },
      ], admin);
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      expect((await rowIn(good.id))?.runtime, "the valid element was not stored").toBe("list-runtime");
      expect(await rowIn(id), "an element without a record created one").toBeNull();
    }
  }, 60_000);

  test("PUT /Agent/ with one element changed at its staged commit answers 409 and stores the other", async () => {
    const admin = await adminAgent("verb2-list-race");
    const a = mkAgent("verb2-list-race-a");
    const b = mkAgent("verb2-list-race-b");
    await seed(a, { displayName: "stored" });
    await seed(b, { displayName: "stored" });
    clearPoint(BEFORE_COMMIT);
    armPoint(BEFORE_COMMIT);
    const pending = putList([
      { id: a.id, name: a.id, kind: "agent", displayName: "from-list", runtime: "list-runtime" },
      { id: b.id, name: b.id, kind: "agent", displayName: "from-list", runtime: "list-runtime" },
    ], admin);
    expect(await waitFor(marker(`paused.${BEFORE_COMMIT}`), 20_000), "no element reached its staged commit").not.toBeNull();
    await adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: a.id, displayName: "theirs" }] });
    writeFileSync(marker(`go.${BEFORE_COMMIT}`), "");
    const res = await pending;
    expect(res.status, res.text.slice(0, 300)).toBe(409);
    const after = await rowIn(a.id);
    expect(after?.displayName, "the other write stands").toBe("theirs");
    expect(after?.runtime, "the refused element was stored").toBe("stored-runtime");
    expect((await rowIn(b.id))?.runtime, "the other element was not stored").toBe("list-runtime");
  }, 60_000);

  test("a verb called inside a section of the same context throws for another id, and that id is writable afterwards", async () => {
    const admin = await adminAgent("verb2-nested-other");
    const other = mkAgent("verb2-nested-other-b");
    await seed(other, { displayName: "stored" });
    const res = await fetch(`${harper.httpURL}/AgentVerbHold3489`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ op: "nested", id: admin.id, other: other.id }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(500);
    expect(text).toContain("a section is already open on this context");
    expect((await rowIn(admin.id))?.runtime, "the nested call wrote nothing").toBe("stored-runtime");
    expect((await rowIn(other.id))?.runtime, "the other id was written").toBe("stored-runtime");
    const after = await sendVerb("PUT", other.id, admin);
    expect(after.status, after.text.slice(0, 300)).toBe(204);
    expect((await rowIn(other.id))?.runtime, "the id stayed locked").toBe("verb-runtime");
  }, 60_000);
});
