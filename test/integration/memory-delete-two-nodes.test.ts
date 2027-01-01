/**
 * memory-delete-two-nodes.test.ts — the owner DELETE of a Memory across TWO
 * real replicating Harper Pro nodes (flair#3510).
 *
 * Run it with `FLAIR_TEST_HARPER_PRO_DIR=<Harper Pro install root> bun test
 * test/integration/memory-delete-two-nodes.test.ts` (and `NODE_BIN` at a Node
 * version that Harper Pro build supports): six tests, about six
 * minutes, because a pair of Harper Pro nodes boots and every case waits out a
 * 30 s hold. Without that variable, or on a host other than Linux (the nodes
 * bind random 127.0.0.0/8 addresses), every test is skipped and the reason is
 * logged.
 *
 * Cases 1 and 2 write on one node and delete on the other, once in each
 * direction, so that the writer's host name sorts first in one of them and last
 * in the other; cases 3 and 4 take one node offline across the DELETE and
 * bring it back on its old data; case 5 repeats the case-1 and case-3 shapes
 * with a MemoryHostSource pointer row written on the peer.
 *
 * Every case expects: DELETE answers 200; the memory (and pointer) is gone on
 * BOTH nodes within 60 s and still gone 30 s later; exactly one
 * MemoryDeletionHistory record per node. The 60 s run from the DELETE, and in a
 * case with a stopped node from the moment that the restarted node holds a
 * marker written after the DELETE. Each node is read directly through its own
 * operations API with its admin user.
 *
 * Fixtures use neutral names (node-a/node-b, host-a/host-b).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import type { HarperInstance } from "../helpers/harper-lifecycle.js";
import { startRestartablePair, type RestartablePair, type Which } from "../helpers/replicated-pair-restart.js";
import {
  PRO_INSTALL_DIR,
  replicatedPairUnsupportedReason,
  waitUntil,
} from "../helpers/replicated-nodes.js";

const CONVERGE_MS = 60_000;
const HOLD_MS = 30_000;
const POLL_MS = 250;

const PAIR_UNSUPPORTED = replicatedPairUnsupportedReason();
/** True without the variable or on a host other than Linux: every test is
 *  skipped, the reason is logged once, below, and nothing starts. */
const SKIP = !PRO_INSTALL_DIR || PAIR_UNSUPPORTED !== null;
if (PAIR_UNSUPPORTED) {
  console.log(`[flair#3510] SKIPPING the two-node DELETE tests: ${PAIR_UNSUPPORTED}.`);
} else if (!PRO_INSTALL_DIR) {
  console.log(
    "[flair#3510] SKIPPING the two-node DELETE tests: FLAIR_TEST_HARPER_PRO_DIR is not set. " +
      "Multi-node replication is a Harper Pro feature; point that variable at a Harper Pro install root to run them.",
  );
}

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }
const owner: TestAgent = (() => {
  const kp = nacl.sign.keyPair();
  return { id: "twonode-owner", publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
})();

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

function basicHeader(inst: HarperInstance): string {
  return "Basic " + Buffer.from(`${inst.admin.username}:${inst.admin.password}`).toString("base64");
}

async function adminOp(inst: HarperInstance, op: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const res = await fetch(inst.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader(inst) },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: await res.text() };
}

async function signed(inst: HarperInstance, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${inst.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(owner, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

/** The row the DELETE acts on, written through the owner's signed PUT. */
function memoryBody(id: string): Record<string, unknown> {
  return {
    id, agentId: owner.id,
    content: `two-node delete gate body for ${id}, long enough for the gate.`,
    durability: "persistent", visibility: "shared",
  };
}

async function readOne(inst: HarperInstance, table: string, attribute: string, value: string): Promise<any | null> {
  const res = await adminOp(inst, {
    operation: "search_by_value", database: "flair", table,
    search_attribute: attribute, search_type: "equals", search_value: value, get_attributes: ["*"],
  });
  expect(res.status, `${rowText()} read ${table}/${attribute}=${value} returned ${res.status}: ${res.body.slice(0, 300)}`).toBe(200);
  return (JSON.parse(res.body) as any[])[0] ?? null;
}

async function memoryOn(inst: HarperInstance, id: string): Promise<any | null> {
  return readOne(inst, "Memory", "id", id);
}

async function pointerOn(inst: HarperInstance, id: string): Promise<any | null> {
  return readOne(inst, "MemoryHostSource", "memoryId", id);
}

async function historyOn(inst: HarperInstance, id: string): Promise<any[]> {
  const res = await adminOp(inst, {
    operation: "search_by_value", database: "flair", table: "MemoryDeletionHistory",
    search_attribute: "memoryId", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  expect(res.status, `${rowText()} history read for ${id} returned ${res.status}: ${res.body.slice(0, 300)}`).toBe(200);
  return JSON.parse(res.body) as any[];
}

/** Fresh primary-store read of one entry: the node that served it, whether it
 *  was found, its nodeId and its version. */
async function entryOn(inst: HarperInstance, table: string, key: string): Promise<any> {
  const res = await fetch(`${inst.httpURL}/EntryProbe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader(inst) },
    body: JSON.stringify({ table, key }),
    signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  expect(res.status, `${rowText()} entry probe on ${table}/${key} returned ${res.status}: ${text.slice(0, 400)}`).toBe(200);
  return JSON.parse(text);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Test-only resource: one fresh primary-store read of an entry, reporting the
// node that served it, the stored nodeId and version.
const PROBE_REL = "dist/resources/zz-test-entry-probe.js";
const PROBE_SRC = `import { Resource, databases, server } from "harper";
export class EntryProbe extends Resource {
  async post(data) {
    const table = databases.flair[String(data.table)];
    const entry = table.primaryStore.getEntry(String(data.key), { uncachedRead: true });
    if (entry == null) return { local: server.hostname, found: false, nodeId: null, version: null };
    const nodeId = typeof entry.nodeId === "bigint" ? Number(entry.nodeId) : entry.nodeId;
    return { local: server.hostname, found: true, nodeId: nodeId === undefined ? null : nodeId, version: entry.version };
  }
}
`;

let pair: RestartablePair;

/** What a case has measured so far. An assertion that fails while a case runs
 *  prints it; a wait that times out does not. */
interface CaseRow {
  case: string;
  id: string;
  order: string;
  delete: number | null;
  goneA: number | null;
  goneB: number | null;
}
let row: CaseRow = { case: "", id: "", order: "", delete: null, goneA: null, goneB: null };
const rowText = (): string => `row ${JSON.stringify(row)}`;

async function waitGone(ids: { memory: string; pointer?: string }, timeoutMs: number): Promise<{ a: number | null; b: number | null }> {
  const start = Date.now();
  const gone: { a: number | null; b: number | null } = { a: null, b: null };
  while (Date.now() - start < timeoutMs) {
    for (const which of ["a", "b"] as const) {
      if (gone[which] !== null) continue;
      const inst = pair.get(which);
      const mem = await memoryOn(inst, ids.memory);
      const ptr = ids.pointer ? await pointerOn(inst, ids.pointer) : null;
      const elapsed = Date.now() - start;
      if (!mem && !ptr && elapsed <= timeoutMs) gone[which] = elapsed;
    }
    if (gone.a !== null && gone.b !== null) return gone;
    await sleep(POLL_MS);
  }
  return gone;
}

/** Wait until both nodes hold a history row for `id`, then return both counts. */
async function historyCounts(id: string): Promise<{ a: number; b: number }> {
  let counts = { a: 0, b: 0 };
  await waitUntil(async () => {
    counts = { a: (await historyOn(pair.a, id)).length, b: (await historyOn(pair.b, id)).length };
    return counts.a >= 1 && counts.b >= 1;
  }, { timeoutMs: CONVERGE_MS, what: `deletion history for ${id} on both nodes` });
  return counts;
}

/** Absent on both nodes, still absent after HOLD_MS, one history row each. */
async function expectSettled(ids: { memory: string; pointer?: string }, hist: { a: number; b: number }): Promise<void> {
  await sleep(HOLD_MS);
  const memA = await memoryOn(pair.a, ids.memory);
  const memB = await memoryOn(pair.b, ids.memory);
  const ptrA = ids.pointer ? await pointerOn(pair.a, ids.pointer) : null;
  const ptrB = ids.pointer ? await pointerOn(pair.b, ids.pointer) : null;
  const histA = (await historyOn(pair.a, ids.memory)).length;
  const histB = (await historyOn(pair.b, ids.memory)).length;
  expect({ memA: Boolean(memA), memB: Boolean(memB), ptrA: Boolean(ptrA), ptrB: Boolean(ptrB) },
    `${rowText()} ${ids.memory}: still absent on both nodes ${HOLD_MS / 1000}s later`).toEqual({ memA: false, memB: false, ptrA: false, ptrB: false });
  expect({ a: histA, b: histB }, `${rowText()} ${ids.memory}: exactly one deletion-history record per node`).toEqual({ a: 1, b: 1 });
  expect({ a: hist.a, b: hist.b }, `${rowText()} ${ids.memory}: one deletion-history record per node when both nodes had one`).toEqual({ a: 1, b: 1 });
}

/** Write a signed memory on `which` and wait until the peer holds it. */
async function writeAndConverge(which: Which, id: string, pointer?: boolean): Promise<void> {
  const res = await signed(pair.get(which), "PUT", `/Memory/${id}`, memoryBody(id));
  const text = await res.text();
  expect([200, 204], `${rowText()} signed PUT of ${id} on node-${which} returned ${res.status}: ${text.slice(0, 300)}`).toContain(res.status);
  if (pointer) await insertPointer(which, id);
  const peer: Which = which === "a" ? "b" : "a";
  await waitUntil(async () => Boolean(await memoryOn(pair.get(peer), id)), { timeoutMs: CONVERGE_MS, what: `memory ${id} to reach node-${peer}` });
  if (pointer) {
    await waitUntil(async () => Boolean(await pointerOn(pair.get(peer), id)), { timeoutMs: CONVERGE_MS, what: `pointer ${id} to reach node-${peer}` });
  }
}

async function insertPointer(which: Which, id: string): Promise<void> {
  const inst = pair.get(which);
  const res = await adminOp(inst, {
    operation: "insert", database: "flair", table: "MemoryHostSource",
    records: [{
      memoryId: id, authorId: owner.id, receivedAt: new Date().toISOString(),
      memoryInstanceToken: randomUUID(),
      hostSource: JSON.stringify({ v: 1, host: "host-a", kind: "run", id: "run-a" }),
    }],
  });
  expect(res.status, `${rowText()} pointer insert on node-${which} returned ${res.status}: ${res.body.slice(0, 300)}`).toBe(200);
}

/** Signed DELETE on `which`; returns the status and fails on anything else. */
async function deleteOn(which: Which, id: string): Promise<number> {
  const res = await signed(pair.get(which), "DELETE", `/Memory/${id}`);
  const text = await res.text();
  expect(res.status, `${rowText()} signed DELETE of ${id} on node-${which} returned ${res.status}: ${text.slice(0, 400)}`).toBe(200);
  return res.status;
}

function nameOrder(): string {
  const sorted = [pair.hostA, pair.hostB].sort();
  return `${sorted[0] === pair.hostA ? "A" : "B"} sorts first (A=${pair.hostA} B=${pair.hostB})`;
}

beforeAll(async () => {
  if (SKIP) return;
  pair = await startRestartablePair({ extraModules: { [PROBE_REL]: PROBE_SRC } });
  await pair.connect();
  const seeded = await adminOp(pair.a, {
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: owner.id, name: owner.id, role: "agent", publicKey: owner.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(seeded.status, `seed owner Agent on node-a returned ${seeded.status}: ${seeded.body.slice(0, 300)}`).toBe(200);
  const probeId = "twonode-auth-probe";
  await waitUntil(async () => (await signed(pair.b, "GET", `/Memory/${probeId}`)).status === 404,
    { timeoutMs: CONVERGE_MS, what: "the owner Agent row to reach node-b" });
  console.log(`[flair#3510] pair up: A=${pair.hostA} B=${pair.hostB} replicationPort=${pair.replicationPort}`);
}, 420_000);

afterAll(async () => {
  if (pair) await pair.stop();
}, 300_000);

describe("owner DELETE of a Memory on two replicating nodes", () => {
  test.skipIf(SKIP)("case 1: written on B, deleted on A", async () => {
    const id = `twonode-c1-${randomUUID().slice(0, 8)}`;
    row = { case: "1", id, order: nameOrder(), delete: null, goneA: null, goneB: null };
    await writeAndConverge("b", id);
    const entry = await entryOn(pair.a, "Memory", id);
    console.log(`[case 1] ${id}: A entry nodeId=${entry.nodeId} version=${entry.version} served-by=${entry.local}; ${row.order}`);
    expect(entry.found, `${rowText()} the memory is present on node-a`).toBe(true);
    expect(entry.nodeId, `${rowText()} node-a's entry nodeId must be > 0 (got ${entry.nodeId})`).toBeGreaterThan(0);
    row.delete = await deleteOn("a", id);
    const gone = await waitGone({ memory: id }, CONVERGE_MS);
    row.goneA = gone.a; row.goneB = gone.b;
    expect([gone.a !== null, gone.b !== null], `${rowText()} gone on both nodes within 60 s`).toEqual([true, true]);
    await expectSettled({ memory: id }, await historyCounts(id));
  }, 300_000);

  test.skipIf(SKIP)("case 2: written on A, deleted on B", async () => {
    const id = `twonode-c2-${randomUUID().slice(0, 8)}`;
    row = { case: "2", id, order: nameOrder(), delete: null, goneA: null, goneB: null };
    await writeAndConverge("a", id);
    const entry = await entryOn(pair.b, "Memory", id);
    console.log(`[case 2] ${id}: B entry nodeId=${entry.nodeId} version=${entry.version} served-by=${entry.local}; ${row.order}`);
    expect(entry.found, `${rowText()} the memory is present on node-b`).toBe(true);
    expect(entry.nodeId, `${rowText()} node-b's entry nodeId must be > 0 (got ${entry.nodeId})`).toBeGreaterThan(0);
    row.delete = await deleteOn("b", id);
    const gone = await waitGone({ memory: id }, CONVERGE_MS);
    row.goneA = gone.a; row.goneB = gone.b;
    expect([gone.a !== null, gone.b !== null], `${rowText()} gone on both nodes within 60 s`).toEqual([true, true]);
    await expectSettled({ memory: id }, await historyCounts(id));
  }, 300_000);
});

/** One node offline across the DELETE, then restarted on its old data. A marker
 *  written on the surviving node after the DELETE shows that replication to the
 *  restarted node runs again; the 60 s for the DELETE run from there. */
async function offlineCase(label: string, i: number, offline: Which, deleter: Which, pointer = false): Promise<void> {
  const id = `twonode-c${label}-${i}-${randomUUID().slice(0, 8)}`;
  row = { case: `${label}.${i}`, id, order: nameOrder(), delete: null, goneA: null, goneB: null };
  await writeAndConverge(offline, id, pointer);
  await pair.stopNode(offline);
  console.log(`[case ${label}.${i}] node-${offline} stopped (process exited), pointer=${pointer}`);
  row.delete = await deleteOn(deleter, id);
  const markerId = `twonode-c${label}-${i}-marker-${randomUUID().slice(0, 8)}`;
  const marker = await signed(pair.get(deleter), "PUT", `/Memory/${markerId}`, memoryBody(markerId));
  expect([200, 204], `${rowText()} marker PUT on node-${deleter} returned ${marker.status}: ${(await marker.text()).slice(0, 300)}`).toContain(marker.status);
  const restartedAt = Date.now();
  await pair.startNode(offline);
  await waitUntil(async () => Boolean(await memoryOn(pair.get(offline), markerId)),
    { timeoutMs: 180_000, what: `marker ${markerId} on restarted node-${offline}` });
  console.log(`[case ${label}.${i}] node-${offline} restarted and caught up in ${Date.now() - restartedAt}ms`);
  const gone = await waitGone({ memory: id, pointer: pointer ? id : undefined }, CONVERGE_MS);
  row.goneA = gone.a; row.goneB = gone.b;
  expect([gone.a !== null, gone.b !== null], `${rowText()} gone on both nodes within 60 s`).toEqual([true, true]);
  await expectSettled({ memory: id, pointer: pointer ? id : undefined }, await historyCounts(id));
}

describe("one node offline across the DELETE", () => {
  test.skipIf(SKIP)("case 3: written on B, B offline, deleted on A (x3)", async () => {
    for (let i = 1; i <= 3; i++) await offlineCase("3", i, "b", "a");
  }, 1_800_000);

  test.skipIf(SKIP)("case 4: written on A, A offline, deleted on B (x3)", async () => {
    for (let i = 1; i <= 3; i++) await offlineCase("4", i, "a", "b");
  }, 1_800_000);
});

describe("case 5: with a MemoryHostSource pointer row written on B", () => {
  test.skipIf(SKIP)("case 5.1: pointer, case-1 shape (written on B, deleted on A)", async () => {
    const id = `twonode-c5a-${randomUUID().slice(0, 8)}`;
    row = { case: "5.1", id, order: nameOrder(), delete: null, goneA: null, goneB: null };
    await writeAndConverge("b", id, true);
    const entry = await entryOn(pair.a, "MemoryHostSource", id);
    console.log(`[case 5.1] ${id}: A pointer nodeId=${entry.nodeId} version=${entry.version} served-by=${entry.local}; ${row.order}`);
    expect(entry.found, `${rowText()} the pointer row is present on node-a`).toBe(true);
    expect(entry.nodeId, `${rowText()} node-a's pointer nodeId must be > 0 (got ${entry.nodeId})`).toBeGreaterThan(0);
    row.delete = await deleteOn("a", id);
    const gone = await waitGone({ memory: id, pointer: id }, CONVERGE_MS);
    row.goneA = gone.a; row.goneB = gone.b;
    expect([gone.a !== null, gone.b !== null], `${rowText()} memory and pointer gone on both nodes within 60 s`).toEqual([true, true]);
    await expectSettled({ memory: id, pointer: id }, await historyCounts(id));
  }, 300_000);

  test.skipIf(SKIP)("case 5.2: pointer, case-3 shape (B offline across the DELETE on A)", async () => {
    await offlineCase("5b", 1, "b", "a", true);
  }, 900_000);
});
