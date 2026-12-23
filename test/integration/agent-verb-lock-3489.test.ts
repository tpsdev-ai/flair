// agent-verb-lock-3489.test.ts — flair#3489 slice 3 part 1, against a REAL
// Harper: the ordinary Agent PATCH decides and writes in its own transaction
// under the per-id write lock, on a row it reads there.
//
// Each describe block names the one check its case pins, and the case fails for
// that reason when the check is removed: the lock (both orders), the commit
// guard (both outside writers), the fresh read, the second own-authority
// decision, and the create refusal on the fresh row.
//
// Build prerequisite: dist/resources/*.js (`bun run build`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper } from "../helpers/harper-lifecycle";
import { linkComponentDependencies } from "../helpers/component-harper-links";

const AFTER_READ = "agent-verb-after-read";
const BEFORE_COMMIT = "agent-verb-before-commit";
const PATCH_PRE = "agent-patch-pre";
const ARRIVED = "agent-lock-arrived";
const ADMITTED = "agent-lock-admitted";
const COMMAND_AFTER_READ = "agent-admin-mutation-after-read";
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
const EXPECTED = process.env.FLAIR_TEST_EXPECT_HARPER_VERSION;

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

/** Test-only resource: the fence switch, the stored version, and a writer whose transaction starts now and commits when told. */
const RESOURCE_SRC = `import { Resource, databases } from "harper";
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
      // wait for itself or swap the context's transaction.
      const options = { context: this.getContext(), store: table.primaryStore, table, id: String(data.id), admin: true, establishes: false };
      await writeAgentVerb(options, async () => {
        await writeAgentVerb(options, async () => ({ kind: "written", value: null }));
        return { kind: "written", value: null };
      });
      return { nested: "no throw" };
    }
    if (data.op === "version") {
      const entry = table.primaryStore.getEntry(String(data.id), { uncachedRead: true });
      return { version: entry === undefined ? null : String(entry.version) };
    }
    // The earlier-started competing writer: its transaction takes its read
    // time now, stages an update, and commits only when its go file appears.
    await withOwnedTransaction(this.getContext(), async (ctx) => {
      await table.update(String(data.id), data.fields, ctx);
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
    writeFileSync(marker(`go.${ARRIVED}`), "");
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
    writeFileSync(marker(`go.${ARRIVED}`), "");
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

describe("the guard at the staged commit — the two writers that do not take the key", () => {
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
      const admin = mkAgent("verb-admin");
      await seed(admin, { role: "admin", admin: true });
      const admitted = await patch(`/Agent/${agent.id}`, { status: "deactivated" }, admin);
      expect(admitted.status, admitted.text.slice(0, 200)).toBe(204);
      expect((await rowIn(agent.id))?.status, "the administrator's status was stored").toBe("deactivated");
    } finally {
      await run({ op: "clear", id: agent.id });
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
    expect(res.status, (await res.text()).slice(0, 200)).toBe(400);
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
    expect(EXPECTED, "FLAIR_TEST_EXPECT_HARPER_VERSION must name the version this run tests").toBeTruthy();
    const agent = mkAgent("verb-ifmatch");
    await seed(agent);
    const res = await patch(`/Agent/${agent.id}`, { runtime: "if-match-runtime" }, agent, { "If-Match": '"1"' });
    if (EXPECTED === "5.4.6") {
      expect(res.status, res.text.slice(0, 200)).toBe(412);
      expect((await rowIn(agent.id))?.runtime, "a refused precondition wrote nothing").toBe("stored-runtime");
    } else {
      expect(res.status, res.text.slice(0, 200)).toBe(204);
    }
  }, 30_000);
});
