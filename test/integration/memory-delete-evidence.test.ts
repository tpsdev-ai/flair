/** A held physical DELETE and the staged-write census on real Harper. */
import { composeComponent } from "../helpers/host-pointer-failing-component";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { HarperInstance, startHarper, stopHarper, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { linkComponentDependencies } from "../helpers/component-harper-links";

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
function assertOwnInstance(harper: HarperInstance): void {
  const http = new URL(harper.httpURL);
  const ops = new URL(harper.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
  }
}
async function authSend(harper: HarperInstance, agent: TestAgent, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(agent, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function adminOp(harper: HarperInstance, op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(op),
  });
}
async function pointerProbe(id: string): Promise<any> {
  const res = await fetch(`${harper.httpURL}/PointerEntryProbe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify({ id }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, `pointer probe returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
async function maintainAs(agent: TestAgent, body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/MemoryMaintenance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: ed25519Header(agent, "POST", "/MemoryMaintenance") },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  expect(res.status, `maintenance returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  const parsed = JSON.parse(text);
  expect(parsed.errors, `maintenance errors: ${text.slice(0, 300)}`).toBe(0);
  return parsed;
}
async function insertRow(harper: HarperInstance, table: string, row: Record<string, unknown>): Promise<void> {
  const res = await adminOp(harper, { operation: "insert", database: "flair", table, records: [row] });
  expect(res.status, `raw insert into ${table} returned ${res.status}: ${(await res.text()).slice(0, 200)}`).toBe(200);
}
async function readRow(harper: HarperInstance, table: string, attribute: string, value: string): Promise<any> {
  const res = await adminOp(harper, {
    operation: "search_by_value", database: "flair", table,
    search_attribute: attribute, search_type: "equals", search_value: value, get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `row read of ${table}/${attribute}=${value} returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return (JSON.parse(text) as any[])[0] ?? null;
}
async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}
async function waitForRelease(point: string, timeoutMs: number): Promise<string | null> {
  const path = join(pauseDir, `released.${point}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.length > 0) return text;
    } catch {
      // not created yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

// Test-only resource: one fresh primary-store read of a MemoryHostSource key.
// Returns a projection of enumerable fields, excluding value and size,
// with entry presence, strict null and version checks.
const PROBE_MODULE_REL = "dist/resources/zz-test-pointer-entry-probe.js";
const PROBE_MODULE_SRC = `import { Resource, databases } from "harper";
export class PointerEntryProbe extends Resource {
  async post(data) {
    const entry = databases.flair.MemoryHostSource.primaryStore.getEntry(String(data.id), { uncachedRead: true });
    if (entry == null) return { found: false, valueIsNull: null, version: null, fields: {} };
    const fields = {};
    for (const name of Object.keys(entry)) {
      if (name === "value" || name === "size") continue;
      const value = entry[name];
      fields[name] = typeof value === "bigint" ? String(value) : value;
    }
    return { found: true, valueIsNull: entry.value === null, version: typeof entry.version === "number" ? entry.version : null, fields };
  }
}
`;

// Test-only resource: seeds one row under a named node's log and reports the
// fresh stored entry's nodeId and version. Seeding under another node id is how
// a single Harper holds a row it would otherwise never write itself.
const ORIGIN_MODULE_REL = "dist/resources/zz-test-origin-probe.js";
const ORIGIN_MODULE_SRC = `import { Resource, databases, server, transaction } from "harper";
const T = (n) => databases.flair[n];
function meta(e) { return e == null ? null : { nodeId: e.nodeId === undefined ? "undefined" : e.nodeId, version: e.version, valueIsNull: e.value === null }; }
export class OriginProbe extends Resource {
  async post(data) {
    if (data.op === "entry") return { local: server.hostname, entry: meta(T(data.table).primaryStore.getEntry(data.id, { uncachedRead: true })) };
    if (data.op === "seed") {
      const t = T(data.table), a = t.auditStore, name = data.name;
      const key = data.row.memoryId ?? data.row.id;
      const nodeId = a.addLogToMaps(name, a.rootStore.useLog(name));
      const version = t.primaryStore.rootStore.getMonotonicTimestamp() + (data.skew || 0);
      const c = { sourceApply: true, timestamp: version };
      const o = { nodeId, viaNodeId: nodeId, version, isNotification: true, ensureLoaded: false, isCopyApply: false, async: true };
      await transaction(c, async () => { const r = await t.getResource({ id: key }, c, o); await r._writeUpdate(key, data.row, true, o); });
      return { nodeId, name, local: server.hostname, entry: meta(t.primaryStore.getEntry(key, { uncachedRead: true })) };
    }
  }
}
`;

const UPSERTED_CONTENT = "revised delete-evidence body, long enough for the gate.";
const TARGET_ID = "delete-evidence-target";

const ARCHIVE_POINTER_ID = "archive-pointer-3508";
const ARCHIVE_NOPTR_ID = "archive-noptr-3508";

const ROLLBACK_ID = "delete-census-target";
const UNREAD_ID = "delete-census-unread";
let component: ReturnType<typeof composeComponent>;
let harper: HarperInstance;
let pauseDir: string;
const owner = mkAgent("lde-owner");

function markers(point: string) {
  return {
    arm: join(pauseDir, `arm.${point}`),
    paused: join(pauseDir, `paused.${point}`),
    go: join(pauseDir, `go.${point}`),
  };
}
async function arm(point: string): Promise<void> {
  clean(point);
  writeFileSync(markers(point).arm, "");
}
function clean(point: string): void {
  for (const name of ["arm", "claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${name}.${point}`), { force: true });
}
function release(point: string): void {
  writeFileSync(markers(point).go, "");
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-delete-evidence-pause-"));
  component = composeComponent({
    "dist/resources/zz-test-delete-census.js": `
      import { databases } from "harper";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { Memory, MemoryDeletionHistory } = databases.flair;
      const put = MemoryDeletionHistory.put;
      MemoryDeletionHistory.put = async function (row, ctx) {
        const result = await put.call(this, row, ctx);
        if (row.memoryId === ${JSON.stringify(ROLLBACK_ID)}) {
          await Memory.delete(${JSON.stringify(UNREAD_ID)}, ctx);
          writeFileSync(join(process.env.FLAIR_TEST_PAUSE_DIR, "staged"), JSON.stringify(ctx.transaction.writes.map(w => w.key)));
        }
        return result;
      };
    `,
    [PROBE_MODULE_REL]: PROBE_MODULE_SRC,
    [ORIGIN_MODULE_REL]: ORIGIN_MODULE_SRC,
  }, process.cwd());
  // The component links the harper package this lane runs, never the checkout's
  // whole node_modules: a lane on another Harper version must not have the
  // loader replace a mismatched entry inside the checkout. The composed copy's
  // whole-tree link is removed (as a link, never through it).
  const linkedModules = join(component.dir, "node_modules");
  if (lstatSync(linkedModules).isSymbolicLink()) unlinkSync(linkedModules);
  else rmSync(linkedModules, { recursive: true, force: true });
  linkComponentDependencies(component.dir);
  harper = await startHarper({ cwd: component.dir, serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  const res = await adminOp(harper, {
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: owner.id, name: owner.id, role: "agent", publicKey: owner.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(res.status, `seed agent returned ${res.status}`).toBe(200);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  component?.cleanup();
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

async function origin(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/OriginProbe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  expect(res.status, `origin probe returned ${res.status}: ${text.slice(0, 400)}`).toBe(200);
  return JSON.parse(text);
}
function originRow(id: string): Record<string, unknown> {
  return {
    id, agentId: owner.id, content: "origin probe body, long enough for the gate.",
    contentHash: id, durability: "persistent", visibility: "shared", archived: false,
    instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z",
  };
}
async function deleteRow(id: string): Promise<Response> {
  return authSend(harper, owner, "DELETE", `/Memory/${id}`);
}
async function historyRows(id: string): Promise<any[]> {
  const res = await adminOp(harper, {
    operation: "search_by_value", database: "flair", table: "MemoryDeletionHistory",
    search_attribute: "memoryId", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `history read for ${id} returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return JSON.parse(text) as any[];
}

describe("ordinary Memory DELETE (real Harper)", () => {
  it("refuses a replacement outside the pinned snapshot after an 11 s hold", async () => {
    const row = {
      id: TARGET_ID, agentId: owner.id,
      content: "delete-evidence target body, long enough for the gate.",
      contentHash: TARGET_ID, durability: "persistent", visibility: "shared", archived: false,
      instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z",
    };
    await insertRow(harper, "Memory", row);

    await arm("memory-delete");
    const pending = authSend(harper, owner, "DELETE", `/Memory/${TARGET_ID}`);
    const paused = await waitForFile(markers("memory-delete").paused, 15_000);
    expect(paused, "delete was not paused at memory-delete").toBe(true);
    // The hold gives Harper time to advance its transaction floor.
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const upsert = await adminOp(harper, {
      operation: "upsert", database: "flair", table: "Memory",
      records: [{ ...row, content: UPSERTED_CONTENT }],
    });
    expect(upsert.status, `upsert during the hold returned ${upsert.status}`).toBe(200);
    release("memory-delete");

    const response = await pending;
    expect(await waitForRelease("memory-delete", 5_000)).toBe("go");
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(409);
    expect(JSON.parse(text).error, "DELETE refusal error").toBe("delete_not_applied");

    const survived = await readRow(harper, "Memory", "id", TARGET_ID);
    expect(survived, "the replacement did not survive").not.toBeNull();
    expect(survived?.content, "the upserted content did not survive").toBe(UPSERTED_CONTENT);
    expect(await readRow(harper, "MemoryDeletionHistory", "memoryId", TARGET_ID),
      "the compensation left a deletion-history row").toBeNull();

    clean("memory-delete");
    const after = await authSend(harper, owner, "DELETE", `/Memory/${TARGET_ID}`);
    const afterText = await after.text();
    expect(after.status, `follow-up DELETE returned ${after.status}: ${afterText.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", TARGET_ID), "the row survived a clean owner delete").toBeNull();
  }, 120_000);

  it("rolls back the Memory, pointer, history and unread write together", async () => {
    const createdAt = new Date().toISOString();
    const row = {
      id: ROLLBACK_ID, agentId: owner.id, createdAt, instanceToken: randomUUID(),
      content: "census target", durability: "persistent", visibility: "shared",
    };
    await insertRow(harper, "Memory", { id: UNREAD_ID, agentId: owner.id, createdAt, content: "unread" });
    await insertRow(harper, "Memory", row);
    await insertRow(harper, "MemoryHostSource", {
      memoryId: row.id, authorId: owner.id, receivedAt: createdAt, memoryInstanceToken: row.instanceToken,
      hostSource: JSON.stringify({ v: 1, host: "host-a", kind: "run", id: "run-a" }),
    });
    const rows = () => Promise.all([
      readRow(harper, "Memory", "id", row.id),
      readRow(harper, "Memory", "id", UNREAD_ID),
      readRow(harper, "MemoryHostSource", "memoryId", row.id),
      readRow(harper, "MemoryDeletionHistory", "memoryId", row.id),
    ]);
    const before = await rows();
    expect(before).toEqual([expect.any(Object), expect.any(Object), expect.any(Object), null]);
    const response = await authSend(harper, owner, "DELETE", `/Memory/${row.id}`);
    expect(response.status).toBe(500);
    expect(JSON.parse(readFileSync(join(pauseDir, "staged"), "utf8")))
      .toEqual([row.id, row.id, expect.any(String), UNREAD_ID]);
    expect(await rows()).toEqual(before);
  }, 60_000);
});

describe("owner DELETE after maintenance archived the memory (real Harper)", () => {
  /** Seeds one expired memory, optional pointer row, runs the owner's maintenance
   *  and returns a projection of its MemoryHostSource entry. */
  async function archive(id: string, withPointer: boolean): Promise<any> {
    const createdAt = new Date().toISOString();
    const instanceToken = randomUUID();
    await insertRow(harper, "Memory", {
      id, agentId: owner.id, content: `archived body ${id}, long enough for the content gate.`,
      contentHash: id, durability: "persistent", visibility: "shared", archived: false,
      instanceToken, createdAt, validTo: "2000-01-01T00:00:00.000Z",
    });
    if (withPointer) {
      await insertRow(harper, "MemoryHostSource", {
        memoryId: id, authorId: owner.id, receivedAt: createdAt, memoryInstanceToken: instanceToken,
        hostSource: JSON.stringify({ v: 1, host: "host-a", kind: "run", id: "run-a" }),
      });
    }
    await maintainAs(owner, {});
    const archived = await readRow(harper, "Memory", "id", id);
    expect(archived?.archived, `maintenance did not archive ${id}`).toBe(true);
    expect(await readRow(harper, "MemoryHostSource", "memoryId", id), `the pointer row for ${id} survived`).toBeNull();
    return pointerProbe(id);
  }

  it("accepts the owner's DELETE after archiving a memory that had a host pointer", async () => {
    const raw = await archive(ARCHIVE_POINTER_ID, true);
    console.log(`pointer store entry for ${ARCHIVE_POINTER_ID}: ${JSON.stringify(raw)}`);
    expect(raw.found).toBe(true);
    expect(raw.valueIsNull).toBe(true);
    expect(typeof raw.version).toBe("number");
    expect(raw.version).toBeGreaterThan(0);
    expect(raw.version).toBeLessThan(8.64e15);
    const response = await authSend(harper, owner, "DELETE", `/Memory/${ARCHIVE_POINTER_ID}`);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", ARCHIVE_POINTER_ID), "the archived row survived its owner's DELETE").toBeNull();
  }, 120_000);

  it("accepts the owner's DELETE after archiving a memory that never had a pointer", async () => {
    const raw = await archive(ARCHIVE_NOPTR_ID, false);
    console.log(`pointer store entry for ${ARCHIVE_NOPTR_ID}: ${JSON.stringify(raw)}`);
    expect(raw.found).toBe(true);
    expect(raw.valueIsNull).toBe(true);
    expect(typeof raw.version).toBe("number");
    expect(raw.version).toBeGreaterThan(0);
    expect(raw.version).toBeLessThan(8.64e15);
    const response = await authSend(harper, owner, "DELETE", `/Memory/${ARCHIVE_NOPTR_ID}`);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", ARCHIVE_NOPTR_ID), "the archived row survived its owner's DELETE").toBeNull();
  }, 120_000);
});

describe("owner DELETE of a row written on another node (real Harper)", () => {
  it("deletes a Memory whose row was written under a node whose name sorts later", async () => {
    const id = "foreign-later";
    const seeded = await origin({ op: "seed", table: "Memory", name: "zzzz-node", row: originRow(id) });
    expect(seeded.entry, "the foreign seed did not store a row").not.toBeNull();
    expect(seeded.entry.nodeId, "the seeded entry is not attributed to another node").toBeGreaterThan(0);

    const response = await deleteRow(id);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", id), "the foreign row survived its owner's DELETE").toBeNull();
    expect(await historyRows(id), "the DELETE did not leave exactly one history record").toHaveLength(1);
  }, 120_000);

  it("deletes a Memory whose row was written under a node whose name sorts earlier (control)", async () => {
    const id = "foreign-earlier";
    const seeded = await origin({ op: "seed", table: "Memory", name: "!!!-node", row: originRow(id) });
    expect(seeded.entry, "the foreign seed did not store a row").not.toBeNull();
    expect(seeded.entry.nodeId, "the seeded entry is not attributed to another node").toBeGreaterThan(0);

    const response = await deleteRow(id);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", id), "the foreign row survived its owner's DELETE").toBeNull();
    expect(await historyRows(id), "the DELETE did not leave exactly one history record").toHaveLength(1);
  }, 120_000);

  it("refuses a stored version seeded 60 seconds ahead, and leaves the row, its version, node ID and null-value status unchanged", async () => {
    const id = "foreign-clock-ahead";
    const seeded = await origin({ op: "seed", table: "Memory", name: "zzzz-node", skew: 60_000, row: originRow(id) });
    expect(seeded.entry, "the foreign seed did not store a row").not.toBeNull();
    expect(seeded.entry.nodeId, "the seeded entry is not attributed to another node").toBeGreaterThan(0);
    const before = await readRow(harper, "Memory", "id", id);
    expect(before, "the seeded row is not readable").not.toBeNull();
    const beforeEntry = (await origin({ op: "entry", table: "Memory", id })).entry;
    expect(beforeEntry, "the seeded entry is not readable").not.toBeNull();

    const response = await deleteRow(id);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(409);
    expect(JSON.parse(text).error, "DELETE refusal error").toBe("delete_not_applied");
    expect(JSON.parse(text).message, "the refusal does not name the clock").toContain("clock");
    expect(JSON.parse(text).message, "the refusal does not name the clock").toContain("ahead");

    const after = await readRow(harper, "Memory", "id", id);
    expect(after, "the refused row was removed anyway").toEqual(before);
    const afterEntry = (await origin({ op: "entry", table: "Memory", id })).entry;
    expect(afterEntry, "the refused row's entry changed").toEqual(beforeEntry);
    expect(afterEntry.nodeId, "the refused row's entry lost its node id").toBe(beforeEntry.nodeId);
    expect(afterEntry.version, "the refused row's entry lost its version").toBe(beforeEntry.version);
    expect(await historyRows(id), "the refusal left a deletion-history record").toHaveLength(0);
  }, 120_000);

  it("deletes a local Memory together with a pointer row written on another node", async () => {
    const id = "local-with-foreign-pointer";
    await insertRow(harper, "Memory", originRow(id));
    const pointer = { memoryId: id, authorId: owner.id, receivedAt: new Date().toISOString(), hostSource: JSON.stringify({ v: 1, host: "host-a", kind: "run", id: "run-a" }) };
    const seeded = await origin({ op: "seed", table: "MemoryHostSource", name: "zzzz-node", row: pointer });
    expect(seeded.entry, "the pointer seed did not store a row").not.toBeNull();
    expect(seeded.entry.nodeId, "the seeded pointer is not attributed to another node").toBeGreaterThan(0);

    const response = await deleteRow(id);
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", id), "the local Memory survived its owner's DELETE").toBeNull();
    expect(await readRow(harper, "MemoryHostSource", "memoryId", id), "the foreign pointer survived the Memory DELETE").toBeNull();
  }, 120_000);
});
