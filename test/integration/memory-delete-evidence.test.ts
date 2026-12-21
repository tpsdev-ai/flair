/**
 * memory-delete-evidence.test.ts — real Harper.
 *
 * An ordinary, non-skill Memory DELETE pins its attempt transaction to the
 * versions its read context observed. A replacement committed while the DELETE
 * is held past the transaction floor advance (11 s) carries a newer version, so
 * the pinned row delete is skipped: the DELETE answers 409 `delete_not_applied`
 * with the replacement present and no deletion-history row, instead of
 * deleting a row it never read. The hold uses the existing `memory-delete`
 * pause point (resources/txn-pause-point.ts), inert unless the fault-injection
 * opt-in is set for this file's Harper.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { HarperInstance, startHarper, stopHarper, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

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

const UPSERTED_CONTENT = "revised delete-evidence body, long enough for the gate.";
const TARGET_ID = "delete-evidence-target";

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
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  const res = await adminOp(harper, {
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: owner.id, name: owner.id, role: "agent", publicKey: owner.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(res.status, `seed agent returned ${res.status}`).toBe(200);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("a held Memory DELETE refuses a replacement it never read (real Harper)", () => {
  it("answers 409 delete_not_applied with the replacement present after the hold passes the floor advance", async () => {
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
    // Hold past Harper's transaction floor advance (11 s), so the replacement
    // below commits with a version above the DELETE's read without needing a
    // clock race.
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const upsert = await adminOp(harper, {
      operation: "upsert", database: "flair", table: "Memory",
      records: [{ id: TARGET_ID, content: UPSERTED_CONTENT }],
    });
    expect(upsert.status, `upsert during the hold returned ${upsert.status}`).toBe(200);
    release("memory-delete");

    const response = await pending;
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(409);
    expect(JSON.parse(text).error, "DELETE refusal error").toBe("delete_not_applied");

    const survived = await readRow(harper, "Memory", "id", TARGET_ID);
    expect(survived, "the replacement was deleted although the DELETE never read it").not.toBeNull();
    expect(survived?.content, "the upserted content did not survive").toBe(UPSERTED_CONTENT);
    expect(await readRow(harper, "MemoryDeletionHistory", "memoryId", TARGET_ID),
      "the compensation left a deletion-history row").toBeNull();

    clean("memory-delete");
    const after = await authSend(harper, owner, "DELETE", `/Memory/${TARGET_ID}`);
    const afterText = await after.text();
    expect(after.status, `follow-up DELETE returned ${after.status}: ${afterText.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", TARGET_ID), "the row survived a clean owner delete").toBeNull();
  }, 120_000);
});
