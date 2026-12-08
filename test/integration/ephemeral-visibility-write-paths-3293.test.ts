// flair#3293 — real Harper: the visibility a Memory row is stored with when
// patch() or put() writes it as ephemeral without one, and the visibility
// backfill on a row written with no visibility.
//
// Rows "with no stored visibility" are inserted through the operations API.
// The visibility backfill also stamps such rows, so each test that relies on
// one checks that no migration cycle has run since the boot cycle
// (HealthDetail lastCycleAt), and the backfill test runs last: it waits for
// the follow-up cycle 30 s after the boot cycle.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  awaitMigrationStateFile,
  startHarper,
  stopHarper,
  type HarperInstance,
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
} from "../helpers/harper-lifecycle";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

const OWNER = mkAgent("agent-a-3293");
const OTHER = mkAgent("agent-b-3293");
const ADMIN = mkAgent("admin-3293");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

let harper: HarperInstance;
let bootCycleAt: string | null = null;

const basic = () => "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");

/** Refuse to run against anything but this file's own scratch instance. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

async function opsCall(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  expect(res.status, `${String(op.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** The stored row, read by primary key through the operations API. */
async function stored(id: string): Promise<Record<string, any> | null> {
  const rows = await opsCall({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function call(method: string, path: string, body: unknown, auth: TestAgent): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { Authorization: ed25519Header(auth, method, path) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${harper.httpURL}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, text: await res.text() };
}

async function migrationCycle(): Promise<{ cyclePhase?: string; lastCycleAt?: string | null }> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: basic() } });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text)?.migrations ?? {};
}

/** No migration cycle has run since the boot cycle. */
async function expectNoCycleSinceBoot(): Promise<void> {
  expect((await migrationCycle()).lastCycleAt, "a migration cycle ran during this test").toBe(bootCycleAt);
}

/** A row written with no visibility, as the operations API stores it. */
async function insertRowWithoutVisibility(id: string): Promise<void> {
  await opsCall({
    operation: "insert", database: "flair", table: "Memory",
    records: [{ id, agentId: OWNER.id, content: `note ${id}`, durability: "standard", archived: false, createdAt: new Date().toISOString() }],
  });
  const row = await stored(id);
  expect(row?.id).toBe(id);
  expect(row?.visibility).toBeUndefined();
}

async function expectPrivateEphemeral(id: string): Promise<void> {
  const row = await stored(id);
  expect(row?.durability).toBe("ephemeral");
  expect(row?.visibility).toBe("private");
  expect((await call("GET", `/Memory/${id}`, undefined, OTHER)).status).toBe(404);
}

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  const createdAt = new Date().toISOString();
  for (const [agent, role] of [[OWNER, "agent"], [OTHER, "agent"], [ADMIN, "admin"]] as const) {
    await opsCall({ operation: "insert", database: "flair", table: "Agent", records: [{ id: agent.id, name: agent.id, role, publicKey: agent.publicKey, createdAt }] });
  }
  const deadline = Date.now() + 90_000;
  let cycle = await migrationCycle();
  while (cycle.cyclePhase !== "done" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    cycle = await migrationCycle();
  }
  expect(cycle.cyclePhase, "the boot migration cycle did not finish").toBe("done");
  bootCycleAt = cycle.lastCycleAt ?? null;
}, HARPER_START_BUDGET_MS + 100_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("flair#3293: the stored visibility of ephemeral rows written by patch(), put() and POST", () => {
  test("a patch() that creates an ephemeral row with visibility omitted or null stores private", async () => {
    for (const visibility of ["omitted", null] as const) {
      const id = `eph-patch-create-${randomUUID()}`;
      const body: Record<string, unknown> = { agentId: OWNER.id, content: `ephemeral entry, visibility ${visibility}`, durability: "ephemeral" };
      if (visibility === null) body.visibility = null;
      const res = await call("PATCH", `/Memory/${id}`, body, ADMIN);
      expect(res.status, res.text).toBeLessThan(300);
      await expectPrivateEphemeral(id);
    }
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that sets ephemeral on a row with no stored visibility stores private", async () => {
    const id = `eph-patch-update-${randomUUID()}`;
    await insertRowWithoutVisibility(id);
    const res = await call("PATCH", `/Memory/${id}`, { durability: "ephemeral" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a put() that updates a row with no stored visibility to ephemeral, visibility omitted, stores private", async () => {
    const id = `eph-put-update-${randomUUID()}`;
    await insertRowWithoutVisibility(id);
    const res = await call("PUT", `/Memory/${id}`, { id, agentId: OWNER.id, content: "now an ephemeral entry", durability: "ephemeral" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that omits durability and visibility on an ephemeral row stores private", async () => {
    const id = `eph-patch-omit-both-${randomUUID()}`;
    await opsCall({
      operation: "insert", database: "flair", table: "Memory",
      records: [{ id, agentId: OWNER.id, content: `note ${id}`, durability: "ephemeral", archived: false, createdAt: new Date().toISOString() }],
    });
    const seeded = await stored(id);
    expect(seeded?.durability).toBe("ephemeral");
    expect(seeded?.visibility).toBeUndefined();
    const res = await call("PATCH", `/Memory/${id}`, { content: "edited ephemeral note" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
    // The visibility backfill also stamps such rows; lastCycleAt is still the boot cycle's.
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a put() with a full body that omits durability and visibility on an ephemeral row stores private", async () => {
    const id = `eph-put-omit-both-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    await opsCall({
      operation: "insert", database: "flair", table: "Memory",
      records: [{ id, agentId: OWNER.id, content: `note ${id}`, durability: "ephemeral", archived: false, createdAt }],
    });
    const seeded = await stored(id);
    expect(seeded?.durability).toBe("ephemeral");
    expect(seeded?.visibility).toBeUndefined();
    const res = await call("PUT", `/Memory/${id}`, { id, agentId: OWNER.id, content: "edited ephemeral note", archived: false, createdAt }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
    // The visibility backfill also stamps such rows; lastCycleAt is still the boot cycle's.
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that creates a standard row with visibility omitted stores private", async () => {
    const id = `patch-create-standard-${randomUUID()}`;
    const res = await call("PATCH", `/Memory/${id}`, { agentId: OWNER.id, content: "standard note created by patch", durability: "standard" }, ADMIN);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", `/Memory/${id}`, undefined, OTHER)).status).toBe(404);
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that creates a persistent row with visibility omitted stores shared", async () => {
    const id = `patch-create-persistent-${randomUUID()}`;
    const res = await call("PATCH", `/Memory/${id}`, { agentId: OWNER.id, content: "persistent note created by patch", durability: "persistent" }, ADMIN);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("shared");
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that creates a permanent row with visibility omitted stores shared", async () => {
    const id = `patch-create-permanent-${randomUUID()}`;
    const res = await call("PATCH", `/Memory/${id}`, { agentId: OWNER.id, content: "permanent note created by patch", durability: "permanent" }, ADMIN);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("shared");
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() of an existing persistent private row with only a content body keeps it private", async () => {
    const id = `patch-update-persistent-private-${randomUUID()}`;
    const post = await call("POST", "/Memory", { id, agentId: OWNER.id, content: "persistent private note", durability: "persistent", visibility: "private" }, OWNER);
    expect(post.status, post.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    const res = await call("PATCH", `/Memory/${id}`, { content: "edited persistent private note" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", `/Memory/${id}`, undefined, OTHER)).status).toBe(404);
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() of an existing standard shared row with only a content body keeps it shared", async () => {
    const id = `patch-update-standard-shared-${randomUUID()}`;
    const post = await call("POST", "/Memory", { id, agentId: OWNER.id, content: "standard shared note", durability: "standard", visibility: "shared" }, OWNER);
    expect(post.status, post.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("shared");
    const res = await call("PATCH", `/Memory/${id}`, { content: "edited standard shared note" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("shared");
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("a patch() that creates a row with durability and visibility omitted stores private", async () => {
    const id = `patch-create-no-durability-${randomUUID()}`;
    const res = await call("PATCH", `/Memory/${id}`, { agentId: OWNER.id, content: "note created by patch" }, ADMIN);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("control: a patch() that creates a persistent row with visibility private stores private", async () => {
    const id = `patch-create-private-${randomUUID()}`;
    const res = await call("PATCH", `/Memory/${id}`, { agentId: OWNER.id, content: "persistent private note created by patch", durability: "persistent", visibility: "private" }, ADMIN);
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    await expectNoCycleSinceBoot();
  }, 60_000);

  test("control: a POST of an ephemeral row with visibility omitted stores private", async () => {
    const id = `eph-post-${randomUUID()}`;
    const res = await call("POST", "/Memory", { id, agentId: OWNER.id, content: "ephemeral entry by post", durability: "ephemeral" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
  }, 60_000);

  test("control: a put() to ephemeral over a row stored private keeps private", async () => {
    const id = `eph-put-private-${randomUUID()}`;
    const post = await call("POST", "/Memory", { id, agentId: OWNER.id, content: "standard note", durability: "standard" }, OWNER);
    expect(post.status, post.text).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    const res = await call("PUT", `/Memory/${id}`, { id, agentId: OWNER.id, content: "now ephemeral", durability: "ephemeral" }, OWNER);
    expect(res.status, res.text).toBeLessThan(300);
    await expectPrivateEphemeral(id);
  }, 60_000);
});

describe("flair#3293: the visibility backfill", () => {
  test("the follow-up backfill stamps a standard row written with no visibility and the run completes", async () => {
    const id = `std-backfill-${randomUUID()}`;
    await insertRowWithoutVisibility(id);
    await expectNoCycleSinceBoot();

    const state = await awaitMigrationStateFile({
      statePath: join(harper.installDir, ".migrations", "state.json"),
      entry: "visibility-backfill",
      getLog: harper.getLog,
      timeoutMs: 100_000,
    });
    const entry = state["visibility-backfill"];
    expect(entry?.lastOutcome, JSON.stringify(entry)).toBe("success");
    expect(entry?.rowsRemaining).toBe(0);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", `/Memory/${id}`, undefined, OTHER)).status).toBe(404);
  }, 120_000);
});
