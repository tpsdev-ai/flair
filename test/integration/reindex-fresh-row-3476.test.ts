/**
 * reindex-fresh-row-3476.test.ts — flair#3476 (real Harper).
 *
 * The single-row `_reindex` re-PUT (`PUT /Memory/<id>` with `_reindex`) built
 * the row it wrote from a read taken BEFORE its write transaction, and inside
 * the transaction compared only the row's identity fields. A concurrent change
 * to `meta` or `metadata` made in that window was overwritten while the reindex
 * answered successfully.
 *
 * The re-PUT now builds its row from the row read inside its write transaction
 * and refuses with 409 `stored_row_changed` when the row is missing or a stored
 * field differs from the row the request was validated against, at either
 * pre-commit check: before the row is built and staged, and again before the
 * commit. "Nothing was written" holds for a pre-commit refusal; a refusal by the
 * post-commit verification can follow a committed write. This re-PUT's final
 * confirmation and its commit are separate operations, so a change after the
 * final confirmation is not covered. The competitor below is a raw
 * operations-API `update`, which takes no Memory write lock.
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
const owner = mkAgent("frr2-owner");

/** The checks this helper makes: loopback host, a port other than the default
 *  9925/9926, and a positive PID for the process this file spawned. */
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

/** A re-PUT whose body carries no `id` at all (the URL-bound target stands). */
function reindexPutWithoutId(id: string, body: Record<string, unknown> = {}): Promise<Response> {
  return authSend(admin, "PUT", `/Memory/${id}`, { _reindex: true, ...body });
}

/** The ids the lexical (BM25) leg returns for `q`, as `owner`. */
async function search(q: string): Promise<string[]> {
  const path = "/SemanticSearch";
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "POST",
    headers: { Authorization: ed25519Header(owner, "POST", path), "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: owner.id, q, limit: 20, includeLegs: true }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `SemanticSearch returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text).legs?.bm25 ?? [];
}
async function indexState(): Promise<{
  state?: string; size?: number; built?: number; startedAt?: number | null;
  workerThreadId?: number; threadsCount?: number;
}> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: basicAuth() } });
  expect(res.status).toBe(200);
  return (await res.json()).bm25 ?? {};
}

/** Insert a fresh string-id Memory row and wait until the change feed has
 *  APPLIED it to an index that was already `ready`. Ready alone does not prove
 *  the feed was drained: a rebuild by table scan admits a row whose feed event
 *  is still queued. Acceptance requires the same ready worker, unchanged
 *  `startedAt` and `built`, a larger index, and the row in the search results
 *  — properties of an incremental apply, not of a scan. A rebuild or an
 *  invalidation restarts the barrier with a fresh marker. */
async function drainFeed(term: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    // Ready BEFORE the marker insert, so the marker can only enter through the
    // feed; a scan rebuild admits it in `built` and is rejected below.
    let before = await indexState();
    while (Date.now() < deadline && (before.state !== "ready" || before.startedAt == null)) {
      await search(term); // a query is what starts a rebuild of an empty index
      before = await indexState();
      if (before.state !== "ready") await new Promise((r) => setTimeout(r, 100));
    }
    if (before.state !== "ready" || before.startedAt == null) {
      throw new Error(`the lexical index did not become ready: state ${JSON.stringify(before)}`);
    }
    const id = `frr2-drain-${Date.now()}-${randomUUID().slice(0, 8)}`;
    await insertRow("Memory", {
      id, agentId: owner.id, content: `${term} ${id}`, contentHash: id,
      durability: "persistent", visibility: "shared", archived: false,
      createdAt: new Date().toISOString(),
    });
    let seen = before;
    let found = false;
    while (Date.now() < deadline) {
      const ids = await search(term);
      const after = await indexState();
      found = ids.includes(id);
      if (after.state === "ready" && found &&
        after.workerThreadId === before.workerThreadId &&
        after.startedAt === before.startedAt &&
        after.built === before.built &&
        (after.size ?? 0) > (before.size ?? 0)) return;
      seen = after;
      // Any rebuild or invalidation since the snapshot: start over with a
      // fresh marker under the same deadline.
      if (after.state !== "ready" ||
        after.workerThreadId !== before.workerThreadId ||
        after.startedAt !== before.startedAt ||
        after.built !== before.built) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (Date.now() >= deadline) {
      throw new Error(`the lexical feed did not drain: state ${JSON.stringify(seen)}, barrier row found ${found}`);
    }
  }
}

/** Wait until a released pause writes its outcome: the consumer has resumed.
 *  Clearing `go` before that leaves the consumer waiting for a marker nobody
 *  writes again. */
async function waitResumed(releasedPath: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(releasedPath, "utf8").includes("go")) return;
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Remove every marker a pause point may have left, so the next hold arms. */
function clearPause(point: string): void {
  for (const marker of ["arm", "claimed", "paused", "released", "go"]) {
    rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  }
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
  harper = await startHarper({ serverEnv: {
    FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
    FLAIR_TEST_PAUSE_DIR: pauseDir,
    FLAIR_TEST_PAUSE_LIMIT_MS: "60000",
    FLAIR_BM25_INDEX: "true",
    FLAIR_RETRIEVAL_MODE: "bm25-only",
  } });
  assertOwnInstance(harper);
  await insertRow("Agent", { id: admin.id, name: admin.id, role: "admin", publicKey: admin.publicKey, createdAt: new Date().toISOString() });
  await insertRow("Agent", { id: owner.id, name: owner.id, role: "agent", publicKey: owner.publicKey, createdAt: new Date().toISOString() });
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

  it("a competitor that changes ONLY `metadata` before staging refuses the re-PUT before its staged write", async () => {
    const id = `frr2-metadata-${Date.now()}`;
    await seed(id, { metadata: "v1", retrievalCount: 3 });
    // Arm the points after the refusal with a pre-written go: if the re-PUT
    // reaches one, it leaves a marker without blocking.
    for (const point of ["memory-reindex-staged", "memory-reindex-confirmed"]) {
      rmSync(join(pauseDir, `paused.${point}`), { force: true });
      rmSync(join(pauseDir, `released.${point}`), { force: true });
      writeFileSync(join(pauseDir, `arm.${point}`), "");
      writeFileSync(join(pauseDir, `go.${point}`), "");
    }
    const { response, released, paused } = await withPaused("memory-reindex", () => reindexPut(id, { retrievalCount: 7 }), () =>
      updateRow("Memory", { id, metadata: "v2" }));
    const text = await response.clone().text();
    expect(paused, "the reindex re-PUT was not paused inside its transaction").toBe(true);
    expect(released).toBe("go");
    expect(response.status, text.slice(0, 200)).toBe(409);
    expect(JSON.parse(text).error).toBe("stored_row_changed");
    const row = await readRow("Memory", id);
    expect(row?.metadata, "the competitor's metadata change was undone").toBe("v2");
    expect(row?.retrievalCount, "the refused re-PUT's bookkeeping change was stored").toBe(3);
    expect(existsSync(join(pauseDir, "paused.memory-reindex-staged")), "the re-PUT reached the staged pause, beyond its expected refusal point").toBe(false);
    expect(existsSync(join(pauseDir, "paused.memory-reindex-confirmed")), "the re-PUT reached the final-confirmation pause, beyond its expected refusal point").toBe(false);
  }, 90_000);

  it("a non-identity change at the staged pause refuses the re-PUT, stands, and the re-PUT's bookkeeping is discarded", async () => {
    const id = `frr2-staged-${Date.now()}`;
    await seed(id, { metadata: "v1", retrievalCount: 3 });
    rmSync(join(pauseDir, "claimed.memory-reindex-confirmed"), { force: true });
    rmSync(join(pauseDir, "paused.memory-reindex-confirmed"), { force: true });
    rmSync(join(pauseDir, "released.memory-reindex-confirmed"), { force: true });
    writeFileSync(join(pauseDir, "arm.memory-reindex-confirmed"), "");
    writeFileSync(join(pauseDir, "go.memory-reindex-confirmed"), "");
    const { response, released, paused } = await withPaused("memory-reindex-staged", () => reindexPut(id, { retrievalCount: 7 }), () =>
      updateRow("Memory", { id, metadata: "v2" }));
    const text = await response.clone().text();
    expect(paused, "the reindex re-PUT was not paused after staging").toBe(true);
    expect(released).toBe("go");
    expect(response.status, text.slice(0, 200)).toBe(409);
    expect(JSON.parse(text).error).toBe("stored_row_changed");
    const row = await readRow("Memory", id);
    expect(row?.metadata, "the competitor's metadata change was undone").toBe("v2");
    expect(row?.retrievalCount, "the aborted re-PUT's bookkeeping change was stored").toBe(3);
    expect(existsSync(join(pauseDir, "paused.memory-reindex-confirmed")), "the re-PUT reached the final-confirmation pause, beyond its expected refusal point").toBe(false);
  }, 90_000);

  it("an omitted id succeeds; an explicit null id keeps main's 409 and leaves storage unchanged", async () => {
    const omitted = `frr2-noid-${Date.now()}`;
    await seed(omitted, { retrievalCount: 3 });
    const ok = await reindexPutWithoutId(omitted, { retrievalCount: 5 });
    expect(ok.status, (await ok.clone().text()).slice(0, 200)).toBe(204);
    expect((await readRow("Memory", omitted))?.retrievalCount, "the omitted-id re-PUT did not land").toBe(5);

    const explicit = `frr2-null-${Date.now()}`;
    await seed(explicit, { metadata: "keep", retrievalCount: 3 });
    const before = await readRow("Memory", explicit);
    const refused = await reindexPut(explicit, { id: null, retrievalCount: 7 });
    const text = await refused.clone().text();
    expect(refused.status, text.slice(0, 200)).toBe(409);
    expect(JSON.parse(text).error).toBe("reindex_would_change_row");
    const after = await readRow("Memory", explicit);
    expect(after?.metadata, "the refused explicit-null re-PUT changed storage").toBe("keep");
    expect(after, "the refused explicit-null re-PUT changed the stored row").toEqual(before);
  }, 90_000);

  it("an omitted-id re-PUT of a row stored with a single-element array id keeps the stored id", async () => {
    const suffix = `${Date.now()}`;
    const storedId = [`frr2-array-${suffix}`];
    const address = storedId[0];
    await insertRow("Memory", {
      id: storedId, agentId: admin.id, content: `reindex array ${suffix}`, contentHash: address,
      durability: "persistent", visibility: "shared", archived: false,
      createdAt: new Date(Date.now() - 60_000).toISOString(), retrievalCount: 3,
    });
    const before = await readRow("Memory", address);
    expect(before, "the array-id row was not stored").not.toBeNull();
    expect(before?.id, "the row was not stored with the array id").toEqual(storedId);
    const res = await reindexPutWithoutId(address, { retrievalCount: 9 });
    const text = await res.clone().text();
    expect(res.status, text.slice(0, 300)).toBe(204);
    const after = await readRow("Memory", address);
    expect(after?.id, "the re-PUT changed the stored id").toEqual(storedId);
    expect(after?.retrievalCount, "the re-PUT's bookkeeping change was not stored").toBe(9);
    // This row's non-string id makes the feed consumer drop the index to
    // `empty`; drain it here — this row's events can invalidate the next case's
    // index — before the next case starts.
    await drainFeed("zebradrain");
  }, 120_000);

  it("a held re-PUT's queued feed event cannot be drained by a poll", async () => {
    const term = "zebrabarrier";
    const pause = (marker: string) => join(pauseDir, `${marker}.lexical-feed-apply`);
    /** A claimed pause still awaiting its go file; any other value means the
     *  consumer resumed ("go", "timeout") or the claim never took ("missing"). */
    const releasedState = (): string => {
      try {
        return readFileSync(pause("released"), "utf8");
      } catch {
        return "missing";
      }
    };
    let release: Promise<Response> | undefined;
    /** One attempt: a fresh array-id row whose insert drops the index to
     *  `empty`, then a re-PUT of it held at the feed. Returns true only when
     *  the pause is awaiting on the consumer that answers these queries. */
    const armHeldRePut = async (): Promise<boolean> => {
      const suffix = `${Date.now()}-${randomUUID().slice(0, 6)}`;
      const storedId = [`frr2-barrier-${suffix}`];
      const address = storedId[0];
      await insertRow("Memory", {
        id: storedId, agentId: admin.id, content: `${term} barrier ${suffix}`, contentHash: address,
        durability: "persistent", visibility: "shared", archived: false,
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      });
      // With the index empty, a marker insert followed by a query would be
      // admitted by a table-scan rebuild even though the feed has not
      // delivered anything.
      const emptyDeadline = Date.now() + 20_000;
      let st = await indexState();
      while (Date.now() < emptyDeadline && st.state !== "empty") {
        await new Promise((r) => setTimeout(r, 100));
        st = await indexState();
      }
      expect(st.state, `index state ${JSON.stringify(st)}`).toBe("empty");

      clearPause("lexical-feed-apply");
      writeFileSync(pause("arm"), "");
      release = reindexPutWithoutId(address, { retrievalCount: 4 });
      if (!(await waitFor(pause("paused"), 10_000))) {
        await release;
        clearPause("lexical-feed-apply");
        return false;
      }
      const resumed = releasedState();
      if (resumed !== "") {
        writeFileSync(pause("go"), "");
        if (resumed !== "missing") await waitResumed(pause("released"));
        await release;
        clearPause("lexical-feed-apply");
        return false;
      }
      return true;
    };

    let held = false;
    for (let attempt = 0; attempt < 3 && !held; attempt++) held = await armHeldRePut();
    expect(held, "the pause never awaited the consumer that answers these queries").toBe(true);
    const heldPut = release as Promise<Response>;

    const drain = drainFeed(term).then(() => "drained");
    const early = await Promise.race([
      drain,
      new Promise((r) => setTimeout(() => r("pending"), 6_000)),
    ]);
    try {
      expect(early, "a completed poll discharged the barrier while the re-PUT's feed event was held").toBe("pending");
    } finally {
      writeFileSync(pause("go"), "");
    }
    const res = await heldPut;
    expect(res.status, (await res.clone().text()).slice(0, 200)).toBe(204);
    await waitResumed(pause("released"));
    expect(await drain, "the barrier did not recover after the held event was released").toBe("drained");
    clearPause("lexical-feed-apply");
  }, 200_000);

  it("a sparse reindex re-PUT keeps the row's lexical entry (held feed)", async () => {
    const id = `frr2-lex-${Date.now()}`;
    const term = "zebraterm";
    await insertRow("Memory", {
      id, agentId: owner.id, content: `${term} sparse reindex lexical body`, contentHash: id,
      durability: "persistent", visibility: "shared", archived: false,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    // Bring the index up and hold it ready with this row in it, so the re-PUT's
    // hook applies directly rather than buffering.
    const deadline = Date.now() + 60_000;
    let ids: string[] = [];
    let state: { state?: string; size?: number } = {};
    while (Date.now() < deadline) {
      ids = await search(term);
      state = await indexState();
      if (state.state === "ready" && (state.size ?? 0) >= 1 && ids.includes(id)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(state.state, `index state ${JSON.stringify(state)}`).toBe("ready");
    expect(ids, "the seeded row was not indexed before the re-PUT").toContain(id);

    const hold = {
      arm: join(pauseDir, "arm.lexical-feed-apply"),
      paused: join(pauseDir, "paused.lexical-feed-apply"),
      released: join(pauseDir, "released.lexical-feed-apply"),
      go: join(pauseDir, "go.lexical-feed-apply"),
    };
    rmSync(hold.paused, { force: true });
    rmSync(hold.released, { force: true });
    // Every other marker a previous hold may have left: a claimed or paused
    // file makes this arm inert, a go file releases it at once.
    clearPause("lexical-feed-apply");
    writeFileSync(hold.arm, "");
    try {
      const res = await reindexPut(id, { retrievalCount: 2 });
      expect(res.status, (await res.clone().text()).slice(0, 200)).toBe(204);
      expect(await waitFor(hold.paused, 15_000), "the change feed consumer was not held").toBe(true);
      const pre = await indexState();
      const after = await search(term);
      const post = await indexState();
      expect(pre.state, `index state before the search ${JSON.stringify(pre)}`).toBe("ready");
      expect(post.state, `index state after the search ${JSON.stringify(post)}`).toBe("ready");
      expect(readFileSync(hold.released, "utf8"), "the feed consumer was released before the search was answered").toBe("");
      expect(after, "the sparse re-PUT removed the row's lexical entry").toContain(id);
    } finally {
      writeFileSync(hold.go, "");
    }
  }, 120_000);

  it("CONTROL: a re-PUT with no concurrent change answers 204 and stores the supplied bookkeeping field", async () => {
    const id = `frr2-ok-${Date.now()}`;
    const TOKEN = randomUUID();
    await seed(id, { instanceToken: TOKEN, meta: { v: 1 }, metadata: "v", retrievalCount: 3 });
    const res = await reindexPut(id, { retrievalCount: 7 });
    const text = await res.clone().text();
    expect(res.status, text.slice(0, 200)).toBe(204);
    const row = await readRow("Memory", id);
    // Check that four seed values survive (content, instanceToken, meta,
    // metadata) and that the supplied retrievalCount lands. The sparse re-PUT
    // does not preserve the seed's contentHash.
    expect(row?.content, "the re-PUT changed the stored content").toBe(`reindex ${id}`);
    expect(row?.instanceToken, "the re-PUT did not preserve the stored token").toBe(TOKEN);
    expect(row?.meta, "the re-PUT dropped the stored meta").toEqual({ v: 1 });
    expect(row?.metadata, "the re-PUT dropped the stored metadata").toBe("v");
    expect(row?.retrievalCount, "the re-PUT did not store the supplied retrievalCount").toBe(7);
  }, 90_000);
});
