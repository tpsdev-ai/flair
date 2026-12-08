/**
 * patch-lexical-index-3303.test.ts — a verified Memory PATCH passes its stored
 * row to the lexical index hook before it returns (flair#3303), against a real
 * Harper.
 *
 * The BM25 change feed consumer is held with the test-only pause point
 * `lexical-feed-apply` (resources/txn-pause-point.ts, enabled by
 * FLAIR_ENABLE_TEST_FAULT_INJECTION and FLAIR_TEST_PAUSE_DIR, set for this
 * file's Harper only). The pause's limit (PAUSE_LIMIT_MS below, 300 s) exceeds
 * this test's timeout (TEST_TIMEOUT_MS, 180 s), and after each search the test
 * checks the pause's release marker is still empty (the consumer has not been
 * released). Each search is also bracketed by index state `ready` on a
 * single-worker instance, and the index's row count moves with the create
 * PATCH. The response does not say whether the index or the corpus scan served a
 * query; the row count and the held consumer are what show the row reached the
 * index while the feed could not deliver it.
 * The row the hook receives is the Harper record the verification read, so this
 * also covers that such a record projects into the index.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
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
function assertOwnInstance(h: HarperInstance): void {
  for (const u of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (!h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing to run: not an instance this test started");
}

/** The pause point's limit; it must exceed TEST_TIMEOUT_MS. */
const PAUSE_LIMIT_MS = 300_000;
const TEST_TIMEOUT_MS = 180_000;

let harper: HarperInstance;
let pauseDir: string;
const owner = mkAgent("agent-a");
const adminAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function adminOp(op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() }, body: JSON.stringify(op) });
}
/** The ids the lexical (BM25) leg returns for `q`. */
async function search(q: string): Promise<string[]> {
  const path = "/SemanticSearch";
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "POST",
    headers: { Authorization: ed25519Header(owner, "POST", path), "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: owner.id, q, limit: 20, includeLegs: true }),
  });
  const text = await res.text();
  expect(res.status, `SemanticSearch returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text).legs?.bm25 ?? [];
}
async function indexState(): Promise<{ state?: string; size?: number; threadsCount?: number }> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: adminAuth() } });
  expect(res.status).toBe(200);
  return (await res.json()).bm25 ?? {};
}
async function waitFor(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-patch-lex-3303-"));
  harper = await startHarper({
    serverEnv: {
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: pauseDir,
      FLAIR_TEST_PAUSE_LIMIT_MS: String(PAUSE_LIMIT_MS),
      // Pin the lexical retrieval settings so ambient values cannot decide the result.
      FLAIR_BM25_INDEX: "true",
      FLAIR_RETRIEVAL_MODE: "bm25-only",
    },
  });
  assertOwnInstance(harper);
  const res = await adminOp({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: owner.id, name: owner.id, role: "agent", publicKey: owner.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(res.status).toBe(200);
  const seed = await adminOp({
    operation: "insert", database: "flair", table: "Memory",
    records: [{ id: "seed-row", agentId: owner.id, content: "seedterm baseline row", durability: "standard", archived: false, createdAt: new Date().toISOString() }],
  });
  expect(seed.status).toBe(200);
}, 240_000);

afterAll(async () => {
  if (pauseDir) writeFileSync(join(pauseDir, "go.lexical-feed-apply"), "");
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("a verified PATCH passes the stored row to the lexical index hook before it returns; a ready index applies it at once", () => {
  it("a PATCH that creates a row and a PATCH that changes its content are each searchable at once, with the change feed held", async () => {
    // Bring the index up (the first query builds it) and wait until it is ready
    // and holds the seed row, so the hook applies at once rather than buffering.
    const deadline = Date.now() + 60_000;
    let ids: string[] = [];
    let state: { state?: string; size?: number } = {};
    while (Date.now() < deadline) {
      ids = await search("seedterm");
      state = await indexState();
      if (state.state === "ready" && (state.size ?? 0) >= 1 && ids.includes("seed-row")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(state.state, `index state ${JSON.stringify(state)}`).toBe("ready");
    expect(ids).toContain("seed-row");

    const hold = {
      arm: join(pauseDir, "arm.lexical-feed-apply"),
      paused: join(pauseDir, "paused.lexical-feed-apply"),
      released: join(pauseDir, "released.lexical-feed-apply"),
      go: join(pauseDir, "go.lexical-feed-apply"),
    };
    const before = await indexState();
    expect(before.threadsCount, `index state ${JSON.stringify(before)}`).toBe(1);
    /** One search with the index ready on both sides and the consumer still held. */
    const heldSearch = async (q: string): Promise<{ ids: string[]; size: number }> => {
      const pre = await indexState();
      const ids = await search(q);
      const post = await indexState();
      expect(pre.state, `index state before "${q}"`).toBe("ready");
      expect(post.state, `index state after "${q}"`).toBe("ready");
      expect(readFileSync(hold.released, "utf8"), `the feed consumer was released before "${q}" was answered`).toBe("");
      return { ids, size: post.size ?? -1 };
    };
    writeFileSync(hold.arm, "");
    try {
      // Admin PATCH on an id with no row creates it for `owner`.
      const id = "patched-row";
      const createPath = `/Memory/${id}`;
      const created = await fetch(`${harper.httpURL}${createPath}`, {
        method: "PATCH",
        headers: { Authorization: adminAuth(), "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: owner.id, content: "createdterm fresh body", durability: "standard", createdAt: new Date().toISOString() }),
      });
      expect([200, 204], `create PATCH returned ${created.status}: ${(await created.text()).slice(0, 300)}`).toContain(created.status);
      // The consumer is now held on an event: nothing after this point reaches
      // the index through the feed.
      expect(await waitFor(hold.paused, 15_000), "the change feed consumer was not held").toBe(true);
      const afterCreate = await heldSearch("createdterm");
      expect(afterCreate.ids).toContain(id);
      expect(afterCreate.size, "the index row count did not grow with the create PATCH").toBe((before.size ?? 0) + 1);

      const changePath = `/Memory/${id}`;
      const changed = await fetch(`${harper.httpURL}${changePath}`, {
        method: "PATCH",
        headers: { Authorization: ed25519Header(owner, "PATCH", changePath), "Content-Type": "application/json" },
        body: JSON.stringify({ content: "replacedterm new body" }),
      });
      expect([200, 204], `change PATCH returned ${changed.status}: ${(await changed.text()).slice(0, 300)}`).toContain(changed.status);
      expect((await heldSearch("replacedterm")).ids).toContain(id);
      expect((await heldSearch("createdterm")).ids).not.toContain(id);
    } finally {
      writeFileSync(hold.go, "");
    }
  }, TEST_TIMEOUT_MS);
});
