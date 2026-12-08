/**
 * memory-delete-evidence.test.ts — real Harper.
 *
 * An ordinary, non-skill Memory DELETE whose row removal does not land answers
 * 409 `delete_not_applied` after its attempts are spent. Each dropped attempt
 * attempts to log one line of diagnostic evidence: the attempt transaction's timestamp
 * and the stored entry's version (both can read `unknown`), and whether an
 * uncached read still finds the row.
 *
 * This test keeps a stored row's version above each attempt transaction's
 * timestamp: it holds the delete at `memory-delete`, commits an operations-API
 * upsert that changes only `content`, releases it, and re-arms for the next
 * attempt at `memory-delete-retry`. The delete's commit then removes nothing
 * (the stored entry's version is newer), the compensation drops the attempt's
 * deletion-history record, and the next attempt repeats. Pause points are from
 * resources/txn-pause-point.ts and are inert unless the fault-injection opt-in
 * is set for this file's Harper.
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
async function waitForLogLines(path: string, pattern: RegExp, count: number, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let lines: string[] = [];
  while (Date.now() < deadline) {
    try {
      lines = readFileSync(path, "utf8").split("\n").filter((line) => pattern.test(line));
    } catch {
      lines = [];
    }
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return lines;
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

const ATTEMPTS = 3;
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

describe("a Memory DELETE whose removal is dropped records diagnostic evidence for each attempt (real Harper)", () => {
  it("answers 409 delete_not_applied with the row, its content and the attempt evidence intact, then deletes", async () => {
    const row = {
      id: TARGET_ID, agentId: owner.id,
      content: "delete-evidence target body, long enough for the gate.",
      contentHash: TARGET_ID, durability: "persistent", visibility: "shared", archived: false,
      instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z",
    };
    await insertRow(harper, "Memory", row);

    await arm("memory-delete");
    const pending = authSend(harper, owner, "DELETE", `/Memory/${TARGET_ID}`);
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const paused = await waitForFile(markers("memory-delete").paused, 15_000);
      expect(paused, `delete was not paused at memory-delete (attempt ${attempt})`).toBe(true);
      const upsert = await adminOp(harper, {
        operation: "upsert", database: "flair", table: "Memory",
        records: [{ id: TARGET_ID, content: UPSERTED_CONTENT }],
      });
      expect(upsert.status, `upsert during attempt ${attempt} returned ${upsert.status}`).toBe(200);
      // Arm the retry point while the delete is held here, so the next hold is
      // armed before it can be reached.
      if (attempt < ATTEMPTS) await arm("memory-delete-retry");
      release("memory-delete");
      if (attempt < ATTEMPTS) {
        const retryPaused = await waitForFile(markers("memory-delete-retry").paused, 15_000);
        expect(retryPaused, `delete was not paused at memory-delete-retry (attempt ${attempt})`).toBe(true);
        await arm("memory-delete");
        release("memory-delete-retry");
        const retryReleased = await waitForRelease("memory-delete-retry", 15_000);
        expect(retryReleased, `the retry pause did not finish (attempt ${attempt})`).not.toBeNull();
        clean("memory-delete-retry");
      }
    }

    const response = await pending;
    const text = await response.text();
    expect(response.status, `DELETE returned ${response.status}: ${text.slice(0, 300)}`).toBe(409);
    expect(JSON.parse(text).error, "DELETE refusal error").toBe("delete_not_applied");

    const survived = await readRow(harper, "Memory", "id", TARGET_ID);
    expect(survived, "the row was deleted although every removal was dropped").not.toBeNull();
    expect(survived?.content, "the upserted content did not survive").toBe(UPSERTED_CONTENT);

    const history = await readRow(harper, "MemoryDeletionHistory", "memoryId", TARGET_ID);
    expect(history, "the compensation left a deletion-history row").toBeNull();

    const pattern = new RegExp(`Memory delete not applied: id=${TARGET_ID} attempt=(\\d+)/${ATTEMPTS} txnTime=([\\d.]+) storedVersion=([\\d.]+) uncached=(\\w+)`);
    const lines = await waitForLogLines(join(harper.installDir, "log", "hdb.log"), pattern, ATTEMPTS, 15_000);
    expect(lines.length, `expected ${ATTEMPTS} evidence lines, saw ${lines.length}`).toBe(ATTEMPTS);
    expect(lines.map((line) => Number(line.match(pattern)?.[1]))).toEqual([1, 2, 3]);
    for (const line of lines) {
      const match = line.match(pattern);
      expect(match, `evidence line did not match: ${line}`).not.toBeNull();
      expect(Number(match?.[2]), `attempt transaction timestamp is not below the stored version: ${line}`)
        .toBeLessThan(Number(match?.[3]));
      expect(match?.[4], `uncached read did not find the row: ${line}`).toBe("present");
    }

    for (const point of ["memory-delete", "memory-delete-retry"]) clean(point);
    const after = await authSend(harper, owner, "DELETE", `/Memory/${TARGET_ID}`);
    const afterText = await after.text();
    expect(after.status, `follow-up DELETE returned ${after.status}: ${afterText.slice(0, 300)}`).toBe(200);
    expect(await readRow(harper, "Memory", "id", TARGET_ID), "the row survived a clean owner delete").toBeNull();
  }, 120_000);
});
