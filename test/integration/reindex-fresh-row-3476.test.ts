/**
 * reindex-fresh-row-3476.test.ts — flair#3476 (real Harper).
 *
 * The single-row `_reindex` re-PUT (`PUT /Memory/<id>` with `_reindex`) built
 * the row it wrote from a read taken BEFORE its write transaction, and inside
 * the transaction compared only the row's identity fields. A concurrent change
 * to any other stored field made in that window (`meta`, `metadata`) was
 * silently undone while the reindex answered 204.
 *
 * The re-PUT now builds its row from the row read inside its write transaction
 * and refuses with 409 `stored_row_changed`, before staging and again before
 * the commit, when any stored field differs from the row the request was
 * validated against. The competitor below is a raw operations-API `update`,
 * which takes no Memory write lock.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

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

let harper: HarperInstance;
let pauseDir: string;

const admin = mkAgent("frr2-admin");

/** Refuse any target that is not the ephemeral instance this file started. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    expect(["127.0.0.1", "localhost"], url).toContain(u.hostname);
    expect(["9925", "9926"], `${url} must be this test's own Harper`).not.toContain(u.port);
  }
  expect(h.process?.pid).toBeGreaterThan(0);
}

const basicAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return text.length > 0 ? JSON.parse(text) : undefined;
}

async function readRow(table: string, id: string): Promise<any> {
  const rows = await ops({ operation: "search_by_hash", database: "flair", table, hash_values: [id], get_attributes: ["*"] });
  return Array.isArray(rows) ? (rows[0] ?? null) : null;
}
async function insertRow(table: string, row: Record<string, unknown>): Promise<void> {
  await ops({ operation: "insert", database: "flair", table, records: [row] });
}
async function updateRow(table: string, row: Record<string, unknown>): Promise<void> {
  await ops({ operation: "update", database: "flair", table, records: [row] });
}

function authSend(agent: TestAgent, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(agent, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

/** One admin `_reindex` re-PUT of an existing row. */
function reindexPut(id: string, body: Record<string, unknown> = {}): Promise<Response> {
  return authSend(admin, "PUT", `/Memory/${id}`, { id, _reindex: true, ...body });
}

async function waitFor(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** Arm `point`, start `trigger`, run `compete` once the trigger is paused inside
 *  that point, release, and await the trigger. */
async function withPaused<T>(point: string, trigger: () => Promise<Response>, compete: () => Promise<T>) {
  for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const pending = trigger();
  const paused = await waitFor(join(pauseDir, `paused.${point}`), 20_000);
  let competed: T | undefined;
  try {
    if (paused) competed = await compete();
  } finally {
    writeFileSync(join(pauseDir, `go.${point}`), "");
  }
  const response = await pending;
  const released = paused ? readFileSync(join(pauseDir, `released.${point}`), "utf8") : "never paused";
  return { response, competed, released, paused };
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3476-pause-"));
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  await insertRow("Agent", { id: admin.id, name: admin.id, role: "admin", publicKey: admin.publicKey, createdAt: new Date().toISOString() });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

/** The row read (and the re-PUT validated) before the write transaction. */
const POINT = "memory-reindex-pre";

describe("flair#3476 — the _reindex re-PUT builds from the row it reads and refuses a changed row (real Harper)", () => {
  const seed = (id: string, extra: Record<string, unknown> = {}) =>
    insertRow("Memory", {
      id, agentId: admin.id, content: `reindex ${id}`, contentHash: id, instanceToken: randomUUID(),
      durability: "persistent", visibility: "shared", archived: false,
      createdAt: new Date(Date.now() - 60_000).toISOString(), ...extra,
    });

  it("a concurrent change to `meta` refuses the re-PUT and the change stands", async () => {
    const id = `frr2-meta-${Date.now()}`;
    await seed(id, { meta: { v: 1 } });
    const { response, released, paused } = await withPaused(POINT, () => reindexPut(id), () => updateRow("Memory", { id, meta: { v: 2 } }));
    const text = await response.clone().text();
    expect(paused, "the reindex re-PUT was not paused before its transaction").toBe(true);
    expect(released).toBe("go");
    expect(response.status, text.slice(0, 200)).toBe(409);
    expect(JSON.parse(text).error).toBe("stored_row_changed");
    const row = await readRow("Memory", id);
    expect(row?.meta, "the concurrent meta change was undone by the re-PUT").toEqual({ v: 2 });
  }, 90_000);

  it("a concurrent ADD of `meta` and `metadata` refuses the re-PUT and both stand", async () => {
    const id = `frr2-add-${Date.now()}`;
    await seed(id);
    const { response, released, paused } = await withPaused(POINT, () => reindexPut(id), () =>
      updateRow("Memory", { id, meta: { v: 1 }, metadata: "v" }));
    const text = await response.clone().text();
    expect(paused, "the reindex re-PUT was not paused before its transaction").toBe(true);
    expect(released).toBe("go");
    expect(response.status, text.slice(0, 200)).toBe(409);
    expect(JSON.parse(text).error).toBe("stored_row_changed");
    const row = await readRow("Memory", id);
    expect(row?.meta, "the concurrently added meta was removed by the re-PUT").toEqual({ v: 1 });
    expect(row?.metadata, "the concurrently added metadata was removed by the re-PUT").toBe("v");
  }, 90_000);

  it("CONTROL: a re-PUT with no concurrent change answers 204 and keeps the row's fields", async () => {
    const id = `frr2-ok-${Date.now()}`;
    const TOKEN = randomUUID();
    await seed(id, { instanceToken: TOKEN, meta: { v: 1 }, metadata: "v" });
    const res = await reindexPut(id);
    const text = await res.clone().text();
    expect(res.status, text.slice(0, 200)).toBe(204);
    const row = await readRow("Memory", id);
    expect(row?.content, "the ordinary re-PUT did not land").toBe(`reindex ${id}`);
    expect(row?.instanceToken, "the re-PUT did not preserve the stored token").toBe(TOKEN);
    expect(row?.meta, "the re-PUT dropped the stored meta").toEqual({ v: 1 });
    expect(row?.metadata, "the re-PUT dropped the stored metadata").toBe("v");
  }, 90_000);
});
