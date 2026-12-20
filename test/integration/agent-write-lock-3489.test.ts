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
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const MODULE_REL = join("dist", "resources", "zz-test-agent-write-lock-3489.js");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

const RESOURCE_SRC = `import { Resource, databases } from "harper";
import { withAgentWriteLock } from "./agent-write-lock.js";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class AgentWriteLock3489 extends Resource {
  async post(data) {
    const store = databases.flair.Agent.primaryStore;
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

let harper: HarperInstance;
let appDir: string;
let pauseDir: string;

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

async function run(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentWriteLock3489`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64"),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

beforeAll(async () => {
  appDir = mkdtempSync(join(tmpdir(), "flair-3489-agent-write-lock-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(appDir, name), { recursive: true });
  }
  if (!existsSync(join(appDir, "dist", "resources", "agent-write-lock.js"))) {
    throw new Error("agent-write-lock-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(appDir, MODULE_REL), RESOURCE_SRC);
  symlinkSync(resolve("node_modules"), join(appDir, "node_modules"), "dir");
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2a-pause-"));
  harper = await startHarper({
    cwd: appDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) rmSync(appDir, { recursive: true, force: true, maxRetries: 4 });
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

/** The admin Basic header for this file's own instance. */
function adminAuth(): string {
  return `Basic ${Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64")}`;
}

/** One operations-API write/read against this instance. */
async function ops(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Seed one Agent row through the operations API (the raw table, no lock). */
async function seedAgent(id: string, fields: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const required = { name: id, publicKey: "pending", createdAt: now, updatedAt: now };
  const result = await ops({ operation: "upsert", database: "flair", table: "Agent", records: [{ ...required, id, ...fields }] });
  if (result.status >= 300) throw new Error(`seed ${id} failed: ${result.status} ${JSON.stringify(result.body)}`);
}

/** One POST of the administrator command resource. */
async function mutate(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${harper.httpURL}/AgentAdminMutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** The stored row, read through the operations API. */
async function storedAgent(id: string): Promise<any> {
  const result = await ops({
    operation: "search_by_value", database: "flair", table: "Agent",
    search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  const rows = Array.isArray(result.body) ? result.body : result.body?.results;
  return Array.isArray(rows) ? rows[0] : undefined;
}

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
});

describe("flair#3489 slice 2a — status, promotion and recheck on the real resource", () => {
  test("status deactivates the row and returns the committed fields", async () => {
    await seedAgent("agent-s2a-status", { kind: "agent", status: "active" });
    const result = await mutate({ op: "status", id: "agent-s2a-status", status: "deactivated" });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.op).toBe("status");
    expect(result.body.update_hashes).toEqual(["agent-s2a-status"]);
    expect(result.body.skipped_hashes).toEqual([]);
    expect(result.body.stored.id).toBe("agent-s2a-status");
    expect(result.body.stored.status).toBe("deactivated");
    expect(typeof result.body.stored.updatedAt).toBe("string");
    expect((await storedAgent("agent-s2a-status")).status).toBe("deactivated");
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
    const result = await mutate({ op: "promote", id: "agent-s2a-surface", defaultTrustTier: "endorsed" });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "surface_principal_dormant" });
    expect((await storedAgent("agent-s2a-surface")).defaultTrustTier).toBeUndefined();
  }, 60_000);

  test("a missing id is agent_not_found, and a numeric id is invalid", async () => {
    const missing = await mutate({ op: "recheck", id: "agent-s2a-absent" });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "agent_not_found" });
    const numeric = await mutate({ op: "recheck", id: 123 });
    expect(numeric.status).toBe(400);
    expect(numeric.body).toEqual({ error: "invalid_agent_id" });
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
    expect(response.body.remedy).toContain("flair principal recheck");

    const refused = await mutate({ op: "promote", id: "agent-s2a-fence", defaultTrustTier: "endorsed" });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe("write_outcome_unknown");

    const cleared = await mutate({ op: "recheck", id: "agent-s2a-fence" });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.fence_cleared).toBe(true);

    const promoted = await mutate({ op: "promote", id: "agent-s2a-fence", defaultTrustTier: "endorsed" });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.stored.defaultTrustTier).toBe("endorsed");
  }, 90_000);
});
