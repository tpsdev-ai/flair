/**
 * older-write-guard-3524.test.ts — flair#3524, real Harper: an owned
 * transaction that reads a row and then writes it does not apply that write
 * over another write it did not read.
 *
 * Two orders:
 *   - the competing write starts LATER and commits between the read and the
 *     staging. The transaction is then held 11 s, longer than two of Harper's
 *     5 s timestamp floor ticks, after which a write without its read's start
 *     time gets a version above the competing one;
 *   - the competing write starts EARLIER (a test-only resource holds its
 *     transaction before the commit) and commits once the owned transaction
 *     has made its last check of the row. When a newer write is already stored,
 *     Harper merges it into that row and the row's version stays.
 * Every case checks the answer and the stored rows. An ordinary PUT or PATCH
 * then runs again on the row as it is now; the log names each such run.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { componentWithReplayProbe, type ProbeComponent } from "../helpers/component-with-replay-probe";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const HOLD_MS = 11_000;
const PAST = "2026-01-01T00:00:00.000Z";
const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
const agent = (id: string): TestAgent => {
  const pair = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(pair.publicKey).toString("base64"), secretKey: pair.secretKey };
};
const owner = agent(`agent-a-${randomUUID()}`);
const other = agent(`agent-b-${randomUUID()}`);
const operator = agent(`agent-c-${randomUUID()}`);

let component: ProbeComponent | undefined;
let harper: HarperInstance;
let pauseDir = "";

const basicAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;
function signed(who: TestAgent, method: string, path: string): string {
  const ts = String(Date.now());
  const nonce = randomUUID();
  const signature = nacl.sign.detached(new TextEncoder().encode(`${who.id}:${ts}:${nonce}:${method}:${path}`), who.secretKey);
  return `TPS-Ed25519 ${who.id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`;
}
interface Answer { status: number; body: any }
async function call(who: TestAgent | "admin", method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(harper.httpURL + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: who === "admin" ? basicAuth() : signed(who, method, path) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
const insert = (table: string, record: Record<string, unknown>) => ops({ operation: "insert", database: "flair", table, records: [record] });
const update = (table: string, record: Record<string, unknown>) => ops({ operation: "update", database: "flair", table, records: [record] });
const rows = (table: string, attribute: string, value: string): Promise<any[]> =>
  ops({ operation: "search_by_value", database: "flair", table, search_attribute: attribute, search_value: value, get_attributes: ["*"] });

const marker = (kind: string, point: string) => join(pauseDir, `${kind}.${point}`);
function arm(point: string): void {
  for (const kind of ["claimed", "paused", "go", "released"]) rmSync(marker(kind, point), { force: true });
  writeFileSync(marker("arm", point), "");
}
async function paused(point: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!existsSync(marker("paused", point))) {
    if (Date.now() > deadline) throw new Error(`the write never paused at ${point}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const release = (point: string) => writeFileSync(marker("go", point), "");
/** Wait until the write stops at the last point of `path`; it is released from the ones before. Arm the first one before the write starts. */
async function pausedAt(path: readonly string[]): Promise<void> {
  for (const [index, point] of path.entries()) {
    await paused(point);
    if (index === path.length - 1) return;
    arm(path[index + 1]);
    release(point);
  }
}
/** The pause ended because the test released it, not because it ran out. */
const releasedByTest = (point: string) => expect(readFileSync(marker("released", point), "utf8"), point).toBe("go");

/** Hold `run` at `at` (the last point of a path), commit `compete` (which starts later), hold `hold` ms more, then let `run` finish. */
async function withLaterWrite(at: string | readonly string[], run: () => Promise<Answer>, compete: () => Promise<unknown>, hold = HOLD_MS): Promise<Answer> {
  const path = [at].flat();
  const point = path[path.length - 1];
  arm(path[0]);
  const pending = run();
  try {
    await pausedAt(path);
    await compete();
    await new Promise((resolve) => setTimeout(resolve, hold));
  } finally {
    release(point);
  }
  const answer = await pending;
  releasedByTest(point);
  return answer;
}

/** Start `older` first and hold it before its commit; hold `run` at `at`, commit `older`, then let `run` finish.
 *  `newer` commits while `older` is held and before `run` starts: Harper then merges `older` into the newer row, whose version stays. */
async function withEarlierWrite(at: string | readonly string[], run: () => Promise<Answer>, older: Record<string, unknown>, newer?: () => Promise<unknown>): Promise<Answer> {
  const path = [at].flat();
  const point = path[path.length - 1];
  arm("older-write");
  const competing = call("admin", "POST", "/OlderWriteProbe3524", older);
  let pending: Promise<Answer> | undefined;
  try {
    await paused("older-write");
    await newer?.();
    arm(path[0]);
    pending = run();
    await pausedAt(path);
    release("older-write");
    expect(await competing).toEqual({ status: 200, body: { committed: true } });
  } finally {
    release("older-write");
    release(point);
  }
  const answer = await pending!;
  releasedByTest("older-write");
  releasedByTest(point);
  return answer;
}

const memory = (id: string, fields: Record<string, unknown> = {}) => ({
  id, agentId: owner.id, content: `${id} body`, contentHash: id, visibility: "shared", durability: "standard", createdAt: PAST,
  archived: false, instanceToken: randomUUID(), summary: "stored", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(), ...fields,
});
const pointer = (id: string) => ({
  memoryId: id, hostSource: JSON.stringify({ v: 1, host: "openclaw", kind: "run", id: "run-aaaaaaaa" }), scopeAtWrite: null,
  authorId: owner.id, memoryInstanceToken: randomUUID(), receivedAt: PAST,
});
async function seedMemory(fields: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const record = memory(`mem-${randomUUID()}`, fields);
  await insert("Memory", record);
  return record;
}
const skill = (id: string, text: string) => ({ id, agentId: owner.id, content: `${id} ${text}`, trigger: "when it applies", tags: ["skill"], durability: "persistent" });
/** A skill's first version, written by its owner. The embedding provider may still be starting: ask again on a 503. */
async function seedSkill(): Promise<string> {
  const id = `skill-${randomUUID()}`;
  let answer = await call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "first"), summary: "stored" });
  for (let attempt = 0; attempt < 5 && answer.status === 503; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    answer = await call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "first"), summary: "stored" });
  }
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return id;
}
const storedMemory = async (id: string) => (await rows("Memory", "id", id))[0] ?? null;
/** The ids the keyword index gives `who` for `q`. */
async function keywordHits(who: TestAgent, q: string): Promise<string[]> {
  const answer = await call(who, "POST", "/SemanticSearch", { agentId: who.id, q, limit: 20, includeLegs: true });
  expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
  return answer.body.legs?.bm25 ?? [];
}
/** Ask for up to 5 s until `who` finds exactly `ids` for `q`. */
async function untilFound(who: TestAgent, q: string, ids: string[]): Promise<void> {
  for (let i = 0; i < 50 && JSON.stringify(await keywordHits(who, q)) !== JSON.stringify(ids); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await keywordHits(who, q), q).toEqual(ids);
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3524-pause-"));
  component = componentWithReplayProbe({
    probe: {
      source: join("test", "fixtures", "older-write-probe-3524", "probe.js"),
      target: join("dist", "resources", "zz-older-write-probe-3524.js"),
      out: "older-write-probe-3524", // unused: the probe writes no files
    },
  });
  harper = await startHarper({
    cwd: component.dir,
    harperBinDir: process.env.FLAIR_TEST_HARPER_BIN_DIR ?? component.sourceRoot,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir, FLAIR_BM25_INDEX: "true", FLAIR_RETRIEVAL_MODE: "bm25-only" },
  });
  for (const url of [harper.httpURL, harper.opsURL]) {
    if (PROTECTED_PORTS.has(new URL(url).port)) throw new Error(`refusing to run against ${url}: not this test's instance`);
  }
  for (const who of [owner, other, operator]) {
    const admin = who === operator;
    await insert("Agent", { id: who.id, name: who.id, role: admin ? "admin" : "agent", admin, publicKey: who.publicKey, createdAt: PAST });
  }
  // The first embedding after a cold start can take longer than a held case waits for its pause.
  await seedSkill();
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  component?.cleanup();
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("a write that started later than the owned transaction (held 11 s)", () => {
  test("purge: the changed row stays, with its pointer row and without a history record, and the answer is 409", async () => {
    const { id } = await seedMemory({ durability: "permanent" });
    await insert("MemoryHostSource", pointer(id));
    const answer = await withLaterWrite("memory-purge-read", () => call("admin", "POST", "/MemoryPurge", { ids: [id] }), () => update("Memory", { id, summary: "newer" }));
    expect(answer).toMatchObject({ status: 409, body: { error: "memory_purge_unconfirmed", ids: [id], removedIds: [] } });
    expect(await storedMemory(id)).toMatchObject({ summary: "newer", durability: "permanent" });
    expect(await rows("MemoryHostSource", "memoryId", id)).toHaveLength(1);
    expect(await rows("MemoryDeletionHistory", "memoryId", id)).toEqual([]);
  }, 60_000);

  test("archive: a changed row stays as it is, and the answer is 409", async () => {
    const { id } = await seedMemory();
    const answer = await withLaterWrite("memory-put", () => call(owner, "POST", "/MemoryArchive", { id, action: "basement" }), () => update("Memory", { id, summary: "newer" }));
    expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
    expect(await storedMemory(id)).toMatchObject({ summary: "newer", archived: false });
  }, 60_000);

  test("archive: a replaced row stays as it is, and the answer is 409", async () => {
    const seeded = await seedMemory();
    const put = { ...seeded, summary: "replaced" };
    const answer = await withLaterWrite("memory-put", () => call(owner, "POST", "/MemoryArchive", { id: seeded.id, action: "basement" }),
      () => call("admin", "POST", "/OlderWriteProbe3524", { table: "Memory", id: seeded.id, put }));
    expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
    expect(await storedMemory(seeded.id)).toMatchObject({ summary: "replaced", archived: false });
  }, 60_000);

  test("PUT: a memory made private stays private, and the write is stored", async () => {
    const { id, content } = await seedMemory();
    const answer = await withLaterWrite("memory-put", () => call(owner, "PUT", `/Memory/${id}`, { id, agentId: owner.id, content, durability: "standard", summary: "edited" }), () => update("Memory", { id, visibility: "private" }));
    expect(answer.status).toBe(200);
    expect(await storedMemory(id)).toMatchObject({ visibility: "private", summary: "edited" });
  }, 60_000);

  for (const verb of ["PUT", "PATCH"] as const) {
    test(`${verb}: a promotion verdict the caller did not send keeps its newer value`, async () => {
      const { id, content } = await seedMemory({ promotionStatus: "pending" });
      const body = { summary: "edited", ...(verb === "PUT" ? { id, agentId: owner.id, content, durability: "standard" } : {}) };
      const answer = await withLaterWrite(verb === "PUT" ? "memory-put" : "memory-patch", () => call(owner, verb, `/Memory/${id}`, body), () => update("Memory", { id, promotionStatus: "approved" }));
      expect(answer.status).toBe(verb === "PUT" ? 200 : 204);
      expect(await storedMemory(id)).toMatchObject({ summary: "edited", promotionStatus: "approved" });
    }, 60_000);
  }

  for (const verb of ["update", "delete"] as const) {
    const run = (id: string) => () => verb === "update" ? call(owner, "PUT", `/Memory/${id}`, skill(id, "second")) : call(owner, "DELETE", `/Memory/${id}`);
    /** The first version is closed; the update's version is the only live one, and a delete leaves none. */
    const expectClosed = async (id: string, answer: Answer, summary: string) => {
      expect(answer).toMatchObject({ status: 200, body: verb === "update" ? { written: true } : { id, deleted: true } });
      expect(await storedMemory(id)).toMatchObject({ summary, validTo: expect.any(String) });
      const live = (await rows("Memory", "skillSubjectId", id)).filter((row) => !row.validTo);
      expect(live.map((row) => [row.id, row.content])).toEqual(verb === "update" ? [[answer.body.id, `${id} second`]] : []);
      expect((await rows("InstructionVersion", "subjectId", id)).map((version) => version.kind).sort()).toEqual(["create", verb].sort());
    };

    test(`skill ${verb}: the closed version keeps a newer field`, async () => {
      const id = await seedSkill();
      await expectClosed(id, await withLaterWrite("skill-version-planned", run(id), () => update("Memory", { id, summary: "newer" })), "newer");
    }, 90_000);

    test(`skill ${verb}: a replaced version is closed as it was replaced`, async () => {
      const id = await seedSkill();
      const put = { ...(await storedMemory(id)), summary: "replaced" };
      await expectClosed(id, await withLaterWrite("skill-version-planned", run(id), () => call("admin", "POST", "/OlderWriteProbe3524", { table: "Memory", id, put })), "replaced");
    }, 90_000);
  }
});

describe("a write that started earlier and commits after the last check", () => {
  for (const { table, ownerField, record } of [
    { table: "MemoryGrant", ownerField: "ownerId", record: { ownerId: owner.id, granteeId: other.id, scope: "read", createdAt: PAST } },
    { table: "WorkspaceState", ownerField: "agentId", record: { agentId: owner.id, ref: "main", provider: "github", timestamp: PAST, createdAt: PAST } },
  ]) {
    test(`owner delete (${table}): a row that went to another owner stays, and the answer is 409`, async () => {
      const id = `row-${randomUUID()}`;
      await insert(table, { id, ...record });
      const answer = await withEarlierWrite("owner-delete-guarded", () => call(owner, "DELETE", `/${table}/${id}`), { table, id, patch: { id, [ownerField]: other.id } });
      expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
      expect((await rows(table, "id", id))[0]?.[ownerField]).toBe(other.id);
    }, 60_000);
  }

  test("purge: a row made permanent stays, nothing of the call is deleted, and the answer is 409", async () => {
    const { id } = await seedMemory();
    await insert("MemoryHostSource", pointer(id));
    const answer = await withEarlierWrite("memory-purge-commit", () => call("admin", "POST", "/MemoryPurge", { ids: [id] }), { table: "Memory", id, patch: { id, durability: "permanent" } });
    expect(answer).toMatchObject({ status: 409, body: { error: "memory_purge_targets_changed", ids: [id] } });
    expect((await storedMemory(id))?.durability).toBe("permanent");
    expect(await rows("MemoryHostSource", "memoryId", id)).toHaveLength(1);
    expect(await rows("MemoryDeletionHistory", "memoryId", id)).toEqual([]);
  }, 60_000);

  test("purge of two rows: a change of the second one keeps both, and the answer is 409", async () => {
    const [first, second] = [await seedMemory({ durability: "permanent" }), await seedMemory({ durability: "permanent" })];
    const ids = [first.id, second.id];
    for (const id of ids) await insert("MemoryHostSource", pointer(id));
    const answer = await withEarlierWrite("memory-purge-commit", () => call("admin", "POST", "/MemoryPurge", { ids }), { table: "Memory", id: second.id, patch: { id: second.id, summary: "older" } });
    expect(answer).toMatchObject({ status: 409, body: { error: "memory_purge_targets_changed", ids: [...ids].sort() } });
    expect(await storedMemory(first.id)).toMatchObject({ summary: "stored", durability: "permanent" });
    expect(await storedMemory(second.id)).toMatchObject({ summary: "older", durability: "permanent" });
    for (const id of ids) {
      expect(await rows("MemoryHostSource", "memoryId", id)).toHaveLength(1);
      expect(await rows("MemoryDeletionHistory", "memoryId", id)).toEqual([]);
    }
  }, 60_000);

  for (const action of ["basement", "restore"] as const) {
    test(`archive (${action}): the changed row stays as it is, and the answer is 409`, async () => {
      const archived = action === "restore";
      const { id } = await seedMemory(archived ? { archived, archivedAt: PAST, archivedBy: owner.id } : {});
      const answer = await withEarlierWrite("memory-locked-staged", () => call(owner, "POST", "/MemoryArchive", { id, action }), { table: "Memory", id, patch: { id, summary: "older" } });
      expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
      expect(await storedMemory(id)).toMatchObject({ summary: "older", archived });
    }, 60_000);
  }

  describe("merged into a newer row, whose version stays", () => {
    test("owner delete: a row that went to another owner stays, and the answer is 409", async () => {
      const id = `row-${randomUUID()}`;
      await insert("MemoryGrant", { id, ownerId: owner.id, granteeId: other.id, scope: "read", createdAt: PAST });
      const answer = await withEarlierWrite("owner-delete-guarded", () => call(owner, "DELETE", `/MemoryGrant/${id}`),
        { table: "MemoryGrant", id, patch: { id, ownerId: other.id } }, () => update("MemoryGrant", { id, scope: "write" }));
      expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
      expect((await rows("MemoryGrant", "id", id))[0]).toMatchObject({ ownerId: other.id, scope: "write" });
    }, 60_000);

    test("purge: a row made permanent stays, and the answer is 409", async () => {
      const { id } = await seedMemory();
      const answer = await withEarlierWrite("memory-purge-commit", () => call("admin", "POST", "/MemoryPurge", { ids: [id] }),
        { table: "Memory", id, patch: { id, durability: "permanent" } }, () => update("Memory", { id, subject: "newer" }));
      expect(answer).toMatchObject({ status: 409, body: { error: "memory_purge_targets_changed", ids: [id] } });
      expect(await storedMemory(id)).toMatchObject({ durability: "permanent", subject: "newer" });
    }, 60_000);

    test("archive: the changed row stays as it is, and the answer is 409", async () => {
      const { id } = await seedMemory();
      const answer = await withEarlierWrite("memory-locked-staged", () => call(owner, "POST", "/MemoryArchive", { id, action: "basement" }),
        { table: "Memory", id, patch: { id, summary: "older" } }, () => update("Memory", { id, subject: "newer" }));
      expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
      expect(await storedMemory(id)).toMatchObject({ summary: "older", subject: "newer", archived: false });
    }, 60_000);
  });

  test("usage: a ledger row stored by another write stays, and the count does not change", async () => {
    const { id } = await seedMemory({ usageCount: 0 });
    const ledger = { id: `${owner.id}:${id}`, agentId: owner.id, memoryId: id, createdAt: PAST, attribution: "stored first" };
    const answer = await withEarlierWrite("usage-claim-guarded", () => call(owner, "POST", "/RecordUsage", { memoryIds: [id] }), { table: "MemoryUsage", id: ledger.id, put: ledger });
    // The answer is the same whether or not a use was counted.
    expect(answer).toMatchObject({ status: 200, body: { recorded: true } });
    expect((await rows("MemoryUsage", "id", ledger.id))[0]).toMatchObject({ createdAt: PAST, attribution: "stored first" });
    expect((await storedMemory(id))?.usageCount).toBe(0);
  }, 60_000);
});

describe("an ordinary PUT or PATCH whose row changes before its commit", () => {
  /** After the write's last read of the row, before its commit. */
  const AT_COMMIT = "staged-write-guarded";
  const putBody = (row: Record<string, any>, fields: Record<string, unknown> = {}) => ({ id: row.id, agentId: row.agentId, content: row.content, durability: "standard", ...fields });
  const patchOf = (id: string, fields: Record<string, unknown>) => ({ table: "Memory", id, patch: { id, ...fields } });
  const putOf = (record: Record<string, any>) => ({ table: "Memory", id: record.id, put: record });
  const write = (verb: "PUT" | "PATCH", row: Record<string, any>, fields: Record<string, unknown>) => () =>
    call(owner, verb, `/Memory/${row.id}`, verb === "PUT" ? putBody(row, fields) : fields);
  const staged = { PUT: "memory-put-staged", PATCH: "memory-patch" };
  const serverLog = () => harper.getLog?.() ?? "";
  /** The runs after the first one that the log names for `id`: each of these lines is the verb, the id and the run, and nothing else. */
  const repeats = (id: string, verb = "PUT"): number[] => serverLog().split("\n").filter((line) => line.includes(id) && line.includes("; run ")).map((line) => {
    const run = Number(line.trimEnd().at(-1));
    expect(line.slice(line.indexOf("[Memory] ")).trimEnd()).toBe(runLine(id, verb, run));
    return run;
  });
  const runLine = (id: string, verb: string, run: number) => `[Memory] ${verb} ${id}: a stored row changed before the commit; run ${run}`;
  /** The log can come after the answer: a line that must be there (after `from`) gets up to 2 s. */
  const awaitLine = async (line: string, from = 0) => {
    for (let i = 0; i < 40 && !serverLog().slice(from).includes(line); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  /** Asserts {@link repeats}. No wait where no further run is expected. */
  const expectRepeats = async (id: string, verb: string, runs: number[]) => {
    if (runs.length) await awaitLine(runLine(id, verb, runs[runs.length - 1]));
    expect(repeats(id, verb)).toEqual(runs);
  };
  /** Nothing the server logged after `from` holds one of `values`. Harper logs the test's own inserts, so `from` comes after them. */
  const notLogged = (from: number, values: string[]) => {
    expect(serverLog().length).toBeGreaterThanOrEqual(from);
    for (const value of values) expect(serverLog().slice(from).includes(value), "the log holds a value of the memory").toBe(false);
  };
  const changed = { status: 409, body: { error: "stored_row_changed" } };
  const changedAtRequestCommit = { status: 409, body: { code: "stored_row_changed" } };
  const grantWrite = () => insert("MemoryGrant", { id: `grant-${randomUUID()}`, ownerId: owner.id, granteeId: other.id, scope: "write", createdAt: PAST });
  const successors = (id: string) => rows("Memory", "supersedes", id);

  for (const verb of ["PUT", "PATCH"] as const) {
    test(`${verb}: with no other write it runs once`, async () => {
      const row = await seedMemory();
      expect((await write(verb, row, { summary: "edited" })()).status).toBe(verb === "PUT" ? 200 : 204);
      expect((await storedMemory(row.id))?.summary).toBe("edited");
      expect(repeats(row.id, verb)).toEqual([]);
    }, 60_000);

    for (const [when, at] of [["earlier", staged[verb]], ["earlier", AT_COMMIT], ["later", AT_COMMIT]] as const) {
      test(`${verb}: a write that started ${when} and commits at ${at} keeps its values, and the ${verb} is stored`, async () => {
        const row = await seedMemory({ promotionStatus: "pending" });
        const change = { visibility: "private", promotionStatus: "approved", summary: "competing" };
        const run = write(verb, row, { summary: "edited" });
        const answer = when === "earlier" ? await withEarlierWrite(at, run, patchOf(row.id, change))
          : await withLaterWrite(at, run, () => update("Memory", { id: row.id, ...change }), 0);
        expect(answer.status, JSON.stringify(answer.body)).toBe(verb === "PUT" ? 200 : 204);
        expect(await storedMemory(row.id)).toMatchObject({ visibility: "private", promotionStatus: "approved", summary: "edited" });
        await expectRepeats(row.id, verb, [2]);
      }, 60_000);
    }

    for (const { name, seed, compete } of [
      { name: "was deleted", compete: (row: any) => ops({ operation: "delete", database: "flair", table: "Memory", ids: [row.id] }) },
      { name: "was replaced", compete: (row: any) => update("Memory", { ...row, instanceToken: randomUUID() }) },
      { name: "went to another agent", compete: (row: any) => update("Memory", { ...row, agentId: other.id }) },
      { name: "has no incarnation token", seed: { instanceToken: null }, compete: (row: any) => update("Memory", { id: row.id, subject: "competing" }) },
    ] as { name: string; seed?: Record<string, unknown>; compete: (row: any) => Promise<unknown> }[]) {
      test(`${verb}: a row that ${name} stays as it is, and the answer is 409 after one run`, async () => {
        const row = await seedMemory(seed);
        let after: any;
        const answer = await withLaterWrite(AT_COMMIT, write(verb, row, { summary: "edited" }), async () => { await compete(row); after = await storedMemory(row.id); }, 0);
        expect(answer).toMatchObject(changed);
        expect(await storedMemory(row.id)).toEqual(after);
        expect(repeats(row.id, verb)).toEqual([]);
      }, 60_000);
    }

    test(`${verb}: a row replaced between two runs stays as it is, and the answer is 409`, async () => {
      const row = await seedMemory();
      const replaced = { ...row, instanceToken: randomUUID(), summary: "replaced" };
      const again = verb === "PUT" ? "memory-put-pre" : "memory-patch-entry";
      const answer = await withLaterWrite(AT_COMMIT, write(verb, row, { summary: "edited" }), async () => {
        await update("Memory", { id: row.id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await update("Memory", replaced);
        release(again);
      }, 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(row.id)).toMatchObject({ summary: "replaced", instanceToken: replaced.instanceToken });
      await expectRepeats(row.id, verb, [2]);
    }, 60_000);

    test(`${verb} that sends a text: a changed text stays, and the answer is 409`, async () => {
      const row = await seedMemory();
      const answer = await withLaterWrite(AT_COMMIT, write(verb, row, { content: "mine", summary: "edited" }), () => update("Memory", { id: row.id, content: "theirs" }), 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(row.id)).toMatchObject({ content: "theirs", summary: "stored" });
      expect(repeats(row.id, verb)).toEqual([]);
    }, 60_000);

    test(`${verb} that sends a text: one changed between two runs stays, and the answer is 409`, async () => {
      const row = await seedMemory();
      const again = verb === "PUT" ? "memory-put-pre" : "memory-patch-entry";
      const answer = await withLaterWrite(AT_COMMIT, write(verb, row, { content: "mine", summary: "edited" }), async () => {
        await update("Memory", { id: row.id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await update("Memory", { id: row.id, content: "theirs" });
        release(again);
      }, 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(row.id)).toMatchObject({ content: "theirs", summary: "stored" });
      await expectRepeats(row.id, verb, [2]);
    }, 60_000);

    test(`${verb}: a change in the first two runs is kept, and the third run is stored`, async () => {
      const row = await seedMemory();
      const from = serverLog().length;
      const answer = await withLaterWrite(AT_COMMIT, write(verb, row, { summary: "edited" }), async () => {
        await update("Memory", { id: row.id, promotionStatus: "approved" });
        arm(staged[verb]);
        release(AT_COMMIT);
        await paused(staged[verb]);
        await update("Memory", { id: row.id, visibility: "private" });
        release(staged[verb]);
      }, 0);
      expect(answer.status).toBe(verb === "PUT" ? 200 : 204);
      expect(await storedMemory(row.id)).toMatchObject({ promotionStatus: "approved", visibility: "private", summary: "edited" });
      await expectRepeats(row.id, verb, [2, 3]);
      notLogged(from, [row.content, row.instanceToken]);
    }, 60_000);
  }

  for (const verb of ["PUT", "PATCH"] as const) {
    test(`${verb}: a change after its commit stays, and the answer is 409 after one run`, async () => {
      const row = await seedMemory();
      const run = write(verb, row, { visibility: "shared", summary: "edited" });
      expect(await withLaterWrite(verb === "PUT" ? "memory-put-verify" : "memory-patch-verify", run, () => update("Memory", { id: row.id, visibility: "private" }), 0)).toMatchObject(changed);
      expect(await storedMemory(row.id)).toMatchObject({ visibility: "private", summary: "edited" });
      expect(repeats(row.id, verb)).toEqual([]);
    }, 60_000);
  }

  test("PUT that names shared: a memory made private meanwhile is shared, as when the PUT arrives later", async () => {
    const row = await seedMemory();
    const answer = await withLaterWrite(AT_COMMIT, write("PUT", row, { visibility: "shared", summary: "edited" }), () => update("Memory", { id: row.id, visibility: "private" }), 0);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(await storedMemory(row.id)).toMatchObject({ visibility: "shared", summary: "edited" });
    await expectRepeats(row.id, "PUT", [2]);
  }, 60_000);

  test("PATCH without a text: a changed text stays, and the PATCH is stored", async () => {
    const row = await seedMemory();
    const answer = await withLaterWrite(AT_COMMIT, write("PATCH", row, { summary: "edited" }), () => update("Memory", { id: row.id, content: "theirs" }), 0);
    expect(answer.status).toBe(204);
    expect(await storedMemory(row.id)).toMatchObject({ content: "theirs", summary: "edited" });
  }, 60_000);

  test("PUT: an earlier write merged into a newer row, whose version stays, keeps its values", async () => {
    const row = await seedMemory();
    const answer = await withEarlierWrite(staged.PUT, write("PUT", row, { summary: "edited" }), patchOf(row.id, { visibility: "private" }), () => update("Memory", { id: row.id, promotionStatus: "approved" }));
    expect(answer.status).toBe(200);
    expect(await storedMemory(row.id)).toMatchObject({ visibility: "private", promotionStatus: "approved", summary: "edited" });
  }, 60_000);

  test("PUT: a change in each of the three runs is kept, the answer is 409, and nothing of the PUT is stored", async () => {
    const row = await seedMemory();
    const hostSource = { v: 1, host: "openclaw", kind: "run", id: "run-cccccccc" };
    const answer = await withLaterWrite("memory-put", write("PUT", row, { summary: "edited", hostSource }), async () => {
      await update("Memory", { id: row.id, contentHash: "changed" });
      arm(staged.PUT);
      release("memory-put");
      await paused(staged.PUT);
      await update("Memory", { id: row.id, contentHash: "changed again" });
      arm(AT_COMMIT);
      release(staged.PUT);
      await paused(AT_COMMIT);
      await update("Memory", { id: row.id, subject: "three" });
      release(AT_COMMIT);
    }, 0);
    expect(answer).toMatchObject(changed);
    expect(await storedMemory(row.id)).toMatchObject({ subject: "three", summary: "stored" });
    expect(await rows("MemoryHostSource", "memoryId", row.id)).toEqual([]);
    await expectRepeats(row.id, "PUT", [2, 3]);
    // The same request stores the row and its pointer once nothing else writes.
    expect((await write("PUT", row, { summary: "edited", hostSource })()).status).toBe(200);
    expect(await rows("MemoryHostSource", "memoryId", row.id)).toHaveLength(1);
  }, 60_000);

  test("PATCH: a change in each of the three runs is kept, the answer is 409, and nothing of the PATCH is stored", async () => {
    const row = await seedMemory();
    const answer = await withLaterWrite(AT_COMMIT, write("PATCH", row, { summary: "edited" }), async () => {
      for (const [value, point, next] of [["one", AT_COMMIT, staged.PATCH], ["two", staged.PATCH, AT_COMMIT], ["three", AT_COMMIT, null]] as const) {
        await update("Memory", { id: row.id, subject: value });
        if (next) arm(next);
        release(point);
        if (next) await paused(next);
      }
    }, 0);
    expect(answer).toMatchObject(changed);
    expect(await storedMemory(row.id)).toMatchObject({ subject: "three", summary: "stored" });
    await expectRepeats(row.id, "PATCH", [2, 3]);
  }, 60_000);

  for (const [name, run] of [
    ["PUT", (id: string) => call(owner, "PUT", `/Memory/${id}`, { id, agentId: owner.id, content: "mine", durability: "standard" })],
    ["POST", (id: string) => call(owner, "POST", "/Memory", { id, agentId: owner.id, content: "mine", durability: "standard" })],
    ["POST to its URL", (id: string) => call(owner, "POST", `/Memory/${id}`, { agentId: owner.id, content: "mine", durability: "standard" })],
    ["POST from inside the process", (id: string) => call("admin", "POST", "/OlderWriteProbe3524", { create: { id, agentId: owner.id, content: "mine", durability: "standard" } })],
    ["an administrator's PATCH", (id: string) => call(operator, "PATCH", `/Memory/${id}`, { agentId: owner.id, content: "mine", durability: "standard" })],
  ] as const) {
    test(`${name} that creates a memory: one that appeared under its id stays, and the answer is 409`, async () => {
      const id = `mem-${randomUUID()}`;
      const answer = await withEarlierWrite(AT_COMMIT, () => run(id), putOf(memory(id, { agentId: other.id, visibility: "private", content: "theirs" })));
      // Over HTTP the request's own commit refuses a POST, so Harper builds that answer.
      expect(answer).toMatchObject(name === "POST" || name === "POST to its URL" ? changedAtRequestCommit : changed);
      expect(await storedMemory(id)).toMatchObject({ agentId: other.id, visibility: "private", content: "theirs" });
      expect(repeats(id)).toEqual([]);
      const free = `mem-${randomUUID()}`;
      const created = await run(free);
      expect([200, 201, 204], JSON.stringify(created.body)).toContain(created.status);
      expect((await storedMemory(free))?.content).toBe("mine");
    }, 60_000);
  }

  test("POST refused at the request's commit because its id was taken: the keyword search finds the stored memory and not the refused text", async () => {
    const id = `mem-${randomUUID()}`;
    const [mine, theirs] = [`mine${randomUUID().slice(0, 8)}`, `theirs${randomUUID().slice(0, 8)}`];
    await untilFound(owner, mine, []);
    const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "POST", "/Memory", { id, agentId: owner.id, content: `${mine} text`, durability: "standard" }), async () => {
      await insert("Memory", memory(id, { agentId: other.id, content: `${theirs} text` }));
      await untilFound(other, theirs, [id]); // the index has the other write before the POST goes on
    }, 0);
    expect(answer).toMatchObject(changedAtRequestCommit);
    await untilFound(other, theirs, [id]);
    expect(await keywordHits(owner, mine)).toEqual([]);
  }, 60_000);

  test("POST that creates a memory: one that appeared before its last read stays, and nothing of the POST is stored", async () => {
    const id = `mem-${randomUUID()}`;
    const theirs = memory(id, { agentId: other.id, visibility: "private", content: "theirs" });
    const answer = await withEarlierWrite("memory-post-verify", () => call(owner, "POST", "/Memory", { id, agentId: owner.id, content: "mine", durability: "standard" }), putOf(theirs));
    expect(answer).toMatchObject(changed);
    expect(await storedMemory(id)).toMatchObject({ agentId: other.id, visibility: "private", content: "theirs" });
  }, 60_000);

  test("POST that cites the memory it closes through a write grant: its own citation is not a change, and both are stored", async () => {
    await grantWrite();
    const old = await seedMemory();
    const id = `mem-${randomUUID()}`;
    const answer = await call(other, "POST", "/Memory", { id, agentId: other.id, content: `${id} text`, durability: "standard", supersedes: old.id, usedMemoryIds: [old.id] });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    expect((await storedMemory(id))?.content).toBe(`${id} text`);
    expect(await storedMemory(old.id)).toMatchObject({ validTo: expect.any(String), usageCount: 1 });
  }, 60_000);

  for (const [name, fields] of [
    ["supersedes", (id: string) => ({ supersedes: id })],
    ["cites", (id: string) => ({ usedMemoryIds: [id] })],
    ["is derived from", (id: string) => ({ derivedFrom: [id] })],
  ] as const) {
    test(`POST that ${name} a memory: when one appears under its id, the answer is 409 and the other memory is unchanged`, async () => {
      const beside = await seedMemory();
      const before = await storedMemory(beside.id);
      const id = `mem-${randomUUID()}`;
      const run = (own: string) => call(owner, "POST", "/Memory", { id: own, agentId: owner.id, content: "mine", durability: "standard", ...fields(beside.id) });
      const answer = await withEarlierWrite(AT_COMMIT, () => run(id), putOf(memory(id, { agentId: other.id, content: "theirs" })));
      expect(answer).toMatchObject(changed);
      expect((await storedMemory(id))?.content).toBe("theirs");
      expect(await storedMemory(beside.id)).toEqual(before);
      expect((await run(`mem-${randomUUID()}`)).status).toBe(201);
      expect(await storedMemory(beside.id)).not.toEqual(before);
    }, 60_000);
  }

  test("POST that cites a memory: a change after its own commit is seen, the answer is 409, and the memory stays stored", async () => {
    const beside = await seedMemory();
    const before = await storedMemory(beside.id);
    const id = `mem-${randomUUID()}`;
    const run = () => call(owner, "POST", "/Memory", { id, agentId: owner.id, content: "mine", durability: "standard", usedMemoryIds: [beside.id] });
    expect(await withLaterWrite("memory-post-verify", run, () => update("Memory", { id, content: "theirs" }), 0)).toMatchObject(changed);
    expect(await storedMemory(id)).toMatchObject({ agentId: owner.id, content: "theirs" });
    expect(await storedMemory(beside.id)).toEqual(before);
    expect(await rows("MemoryUsage", "memoryId", beside.id)).toEqual([]);
  }, 60_000);

  test("a PUT composed into its caller's transaction is not run again: a row that changed before the PUT stages its write is refused once", async () => {
    const row = await seedMemory();
    const compose = () => call("admin", "POST", "/OlderWriteProbe3524", { composed: putBody(row, { summary: "edited" }), beside: { id: `soul-${randomUUID()}`, agentId: owner.id, key: "k", value: "v", createdAt: PAST } });
    expect(await withLaterWrite("memory-put", compose, () => update("Memory", { id: row.id, contentHash: "changed" }), 0)).toEqual({ status: 200, body: { refused: 409 } });
    expect(await storedMemory(row.id)).toMatchObject({ summary: "stored", contentHash: "changed" });
    expect(repeats(row.id)).toEqual([]);
  }, 60_000);

  test("a PUT composed into its caller's transaction is not run again after it staged its write, and nothing of the caller is stored", async () => {
    const row = await seedMemory();
    const beside = { id: `soul-${randomUUID()}`, agentId: owner.id, key: "k", value: "v", createdAt: PAST };
    const compose = () => call("admin", "POST", "/OlderWriteProbe3524", { composed: putBody(row, { summary: "edited" }), beside });
    expect(await withLaterWrite(staged.PUT, compose, () => update("Memory", { id: row.id, contentHash: "changed" }), 0)).toEqual({ status: 200, body: { refused: 409 } });
    expect(await storedMemory(row.id)).toMatchObject({ summary: "stored", contentHash: "changed" });
    expect(await rows("Soul", "id", beside.id)).toEqual([]);
    expect(repeats(row.id)).toEqual([]);
    expect(await compose()).toEqual({ status: 200, body: { stored: true } });
    expect((await storedMemory(row.id))?.summary).toBe("edited");
    expect(await rows("Soul", "id", beside.id)).toHaveLength(1);
  }, 60_000);

  test("PUT _reindex: a changed row stays as it is, and the answer is 409 after one run", async () => {
    const row = await seedMemory();
    const reindex = () => call(operator, "PUT", `/Memory/${row.id}`, { id: row.id, _reindex: true });
    expect(await withEarlierWrite(AT_COMMIT, reindex, patchOf(row.id, { visibility: "private" }))).toMatchObject(changed);
    expect((await storedMemory(row.id))?.visibility).toBe("private");
    expect(repeats(row.id)).toEqual([]);
    expect((await reindex()).status).toBe(204);
  }, 60_000);

  for (const verb of ["PUT", "POST"] as const) {
    test(`${verb} with supersedes: the closed memory keeps a change made before the close commits`, async () => {
      const old = await seedMemory();
      const id = `mem-${randomUUID()}`;
      const body = { id, agentId: owner.id, content: `${id} text`, durability: "standard", supersedes: old.id };
      const answer = await withEarlierWrite(["supersede-close-staged", AT_COMMIT], () => call(owner, verb, verb === "PUT" ? `/Memory/${id}` : "/Memory", body), patchOf(old.id, { visibility: "private", summary: "competing" }));
      expect([200, 201], JSON.stringify(answer.body)).toContain(answer.status);
      expect(await storedMemory(old.id)).toMatchObject({ visibility: "private", summary: "competing", validTo: expect.any(String) });
    }, 60_000);
  }

  describe("a memory that closes another agent's memory through a write grant", () => {
    const successor = (old: Record<string, any>) => {
      const id = `mem-${randomUUID()}`;
      return { id, agentId: other.id, content: `${id} text`, durability: "standard", supersedes: old.id };
    };
    const put = (body: Record<string, any>) => () => call(other, "PUT", `/Memory/${body.id}`, body);

    test("PUT: a changed summary of the closed memory is kept, and both are stored", async () => {
      await grantWrite();
      const old = await seedMemory();
      const body = successor(old);
      const answer = await withEarlierWrite(AT_COMMIT, put(body), patchOf(old.id, { summary: "competing" }));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(old.id)).toMatchObject({ summary: "competing", validTo: expect.any(String) });
      expect((await storedMemory(body.id))?.content).toBe(body.content);
      await expectRepeats(body.id, "PUT", [2]);
    }, 60_000);

    test("PUT: a memory made private is not closed under a successor that names shared, and nothing is stored", async () => {
      await grantWrite();
      const old = await seedMemory();
      const body = { ...successor(old), visibility: "shared" };
      const answer = await withEarlierWrite(AT_COMMIT, put(body), patchOf(old.id, { visibility: "private" }));
      expect(answer).toMatchObject({ status: 403, body: { error: "grant_cannot_change_visibility" } });
      expect((await storedMemory(old.id))?.visibility).toBe("private");
      expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
      expect(await successors(old.id)).toEqual([]);
    }, 60_000);

    test("PUT: a replaced memory is not closed, nothing is stored, and the answer is 409 after one run", async () => {
      await grantWrite();
      const old = await seedMemory();
      const body = successor(old);
      const answer = await withLaterWrite(AT_COMMIT, put(body), () => update("Memory", { ...old, instanceToken: randomUUID() }), 0);
      expect(answer).toMatchObject(changed);
      expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
      expect(await successors(old.id)).toEqual([]);
      expect(repeats(body.id)).toEqual([]);
    }, 60_000);

    for (const [name, compete] of [
      ["was deleted", (old: any) => ops({ operation: "delete", database: "flair", table: "Memory", ids: [old.id] })],
      ["went to a third agent", (old: any) => update("Memory", { ...old, agentId: operator.id })],
      ["lost its incarnation token", (old: any) => update("Memory", { ...old, instanceToken: null })],
    ] as const) {
      test(`PUT: a memory that ${name} is not closed, nothing is stored, and the answer is 409 after one run`, async () => {
        await grantWrite();
        const old = await seedMemory();
        const body = successor(old);
        expect(await withLaterWrite(AT_COMMIT, put(body), () => compete(old), 0)).toMatchObject(changed);
        expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
        expect(await successors(old.id)).toEqual([]);
        expect(repeats(body.id)).toEqual([]);
      }, 60_000);
    }

    test("PUT with a text over a memory of the caller: a changed text of the closed memory is kept, and both are stored", async () => {
      await grantWrite();
      const [old, target] = [await seedMemory(), await seedMemory({ agentId: other.id })];
      const answer = await withLaterWrite(AT_COMMIT, put(putBody(target, { summary: "edited", supersedes: old.id })), () => update("Memory", { id: old.id, content: "theirs" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(target.id)).toMatchObject({ summary: "edited", supersedes: old.id });
      expect(await storedMemory(old.id)).toMatchObject({ content: "theirs", validTo: expect.any(String) });
      await expectRepeats(target.id, "PUT", [2]);
    }, 60_000);

    test("PUT that creates: a memory that appeared under its id between two runs stays, and the answer is 409", async () => {
      await grantWrite();
      const old = await seedMemory();
      const body = successor(old);
      const answer = await withLaterWrite(AT_COMMIT, put(body), async () => {
        await update("Memory", { id: old.id, summary: "competing" });
        arm("memory-put-pre");
        release(AT_COMMIT);
        await paused("memory-put-pre");
        await insert("Memory", memory(body.id, { agentId: other.id, content: "theirs" }));
        release("memory-put-pre");
      }, 0);
      expect(answer).toMatchObject(changed);
      expect((await storedMemory(body.id))?.content).toBe("theirs");
      expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
    }, 60_000);

    for (const [name, changes] of [
      ["after the closed memory changed", ["old"]],
      ["after the caller's memory changed", ["target"]],
      ["after the caller's memory changed in two runs", ["target", "target"]],
    ] as const) {
      test(`PUT over a memory of the caller: a memory to close that is replaced between two runs, ${name}, is not closed, and the answer is 409`, async () => {
        await grantWrite();
        const [old, target] = [await seedMemory(), await seedMemory({ agentId: other.id })];
        const replaced = { ...old, instanceToken: randomUUID() };
        // The second run of two is refused at its first check, after it read the memory to close.
        const points = [AT_COMMIT, "memory-put"].slice(0, changes.length);
        const answer = await withLaterWrite(AT_COMMIT, put(putBody(target, { summary: "edited", supersedes: old.id })), async () => {
          for (const [index, change] of changes.entries()) {
            await update("Memory", { id: change === "old" ? old.id : target.id, contentHash: `changed ${index}` });
            const next = points[index + 1] ?? "memory-put-pre";
            arm(next);
            release(points[index]);
            await paused(next);
          }
          await update("Memory", replaced);
          release("memory-put-pre");
        }, 0);
        expect(answer).toMatchObject(changed);
        expect(await storedMemory(old.id)).toMatchObject({ instanceToken: replaced.instanceToken });
        expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
        expect((await storedMemory(target.id))?.summary).toBe("stored");
        await expectRepeats(target.id, "PUT", changes.map((_, index) => index + 2));
      }, 60_000);
    }

    const token = randomUUID();
    const remove = (id: string) => ops({ operation: "delete", database: "flair", table: "Memory", ids: [id] });
    for (const { fate, points = [AT_COMMIT], between, seed = {}, body = {} } of [
      { fate: "is replaced", points: ["memory-put", staged.PUT], between: { instanceToken: token } },
      { fate: "moves to the caller", between: { agentId: other.id } },
      { fate: "moves to a third agent", between: { agentId: operator.id } },
      { fate: "is replaced by a private one, while the PUT names shared", between: { instanceToken: token, visibility: "private" }, body: { visibility: "shared" } },
      { fate: "is deleted", between: null },
      { fate: "is deleted, while the caller's memory already names it", between: null, seed: { supersedes: true } },
    ] as { fate: string; points?: string[]; between: Record<string, unknown> | null; seed?: { supersedes?: true }; body?: Record<string, unknown> }[]) {
      for (const at of points) {
        test(`PUT over a memory of the caller, whose first run is refused at ${at}: a memory to close that ${fate} before the second run is not closed, and the answer is 409`, async () => {
          await grantWrite();
          const old = await seedMemory();
          const target = await seedMemory({ agentId: other.id, ...(seed.supersedes ? { supersedes: old.id } : {}) });
          const answer = await withLaterWrite(at, put(putBody(target, { summary: "edited", supersedes: old.id, ...body })), async () => {
            await update("Memory", { id: target.id, contentHash: "changed" });
            arm("memory-put-pre");
            release(at);
            await paused("memory-put-pre");
            await (between ? update("Memory", { id: old.id, ...between }) : remove(old.id));
            release("memory-put-pre");
          }, 0);
          expect(answer).toMatchObject(changed);
          const after = await storedMemory(old.id);
          if (between) expect({ ...after, validTo: after?.validTo ?? null }).toMatchObject({ ...old, ...between, validTo: null });
          else expect(after).toBeNull();
          expect(await storedMemory(target.id)).toMatchObject({ summary: "stored", contentHash: "changed" });
          expect((await successors(old.id)).map((row) => row.id)).toEqual(seed.supersedes ? [target.id] : []);
          await expectRepeats(target.id, "PUT", [2]);
        }, 60_000);
      }
    }

    test("PUT over a memory of the caller: a memory to close that is replaced after the second run read it is not closed, and the answer is 409", async () => {
      await grantWrite();
      const [old, target] = [await seedMemory(), await seedMemory({ agentId: other.id })];
      const answer = await withLaterWrite(AT_COMMIT, put(putBody(target, { summary: "edited", supersedes: old.id })), async () => {
        await update("Memory", { id: target.id, contentHash: "changed" });
        arm("memory-put");
        release(AT_COMMIT);
        await paused("memory-put");
        await update("Memory", { id: old.id, instanceToken: token });
        release("memory-put");
      }, 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(old.id)).toMatchObject({ instanceToken: token });
      expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
      expect((await storedMemory(target.id))?.summary).toBe("stored");
    }, 60_000);

    test("PUT over a memory of the caller: a later write on it is kept, and the close and the PUT are stored once", async () => {
      await grantWrite();
      const [old, target] = [await seedMemory(), await seedMemory({ agentId: other.id })];
      const answer = await withLaterWrite("memory-put", put(putBody(target, { summary: "edited", supersedes: old.id })), () => update("Memory", { id: target.id, promotionStatus: "approved", contentHash: "changed" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(target.id)).toMatchObject({ promotionStatus: "approved", summary: "edited", supersedes: old.id });
      expect((await storedMemory(old.id))?.validTo).toEqual(expect.any(String));
    }, 60_000);

    for (const order of ["earlier", "later"] as const) {
      test(`POST: a memory made private by a write that started ${order} is not closed, nothing is stored, and the answer is 409`, async () => {
        await grantWrite();
        const old = await seedMemory();
        const { id: _id, ...body } = successor(old);
        const change = { visibility: "private", summary: "competing" };
        const run = () => call(other, "POST", "/Memory", body);
        const answer = order === "earlier" ? await withEarlierWrite(AT_COMMIT, run, patchOf(old.id, change)) : await withLaterWrite(AT_COMMIT, run, () => update("Memory", { id: old.id, ...change }), 0);
        expect(answer).toMatchObject(changedAtRequestCommit);
        expect(await storedMemory(old.id)).toMatchObject(change);
        expect((await storedMemory(old.id))?.validTo ?? null).toBeNull();
        expect(await successors(old.id)).toEqual([]);
        expect((await run()).status).toBe(201);
      }, 60_000);
    }

    test("POST refused at the request's commit: the keyword search still finds the memory it would have closed, and not the refused text", async () => {
      await grantWrite();
      const [mine, theirs] = [`mine${randomUUID().slice(0, 8)}`, `theirs${randomUUID().slice(0, 8)}`];
      const old = await seedMemory({ content: `${theirs} text` });
      await untilFound(owner, theirs, [old.id]);
      const body = { ...successor(old), content: `${mine} text` };
      const answer = await withLaterWrite(AT_COMMIT, () => call(other, "POST", "/Memory", body), async () => {
        const again = `again${randomUUID().slice(0, 8)}`;
        await update("Memory", { id: old.id, content: `${theirs} text ${again}` });
        await untilFound(owner, again, [old.id]); // the index has the other write before the POST goes on
      }, 0);
      expect(answer).toMatchObject(changedAtRequestCommit);
      await untilFound(owner, theirs, [old.id]);
      expect(await keywordHits(other, mine)).toEqual([]);
    }, 60_000);

    test("POST over a private memory: neither the 409 nor the server's log holds that memory", async () => {
      await grantWrite();
      const old = await seedMemory({ visibility: "private" });
      const from = serverLog().length;
      const answer = await withLaterWrite(AT_COMMIT, () => call(other, "POST", "/Memory", successor(old)), () => update("Memory", { id: old.id, summary: "competing" }), 0);
      expect(answer).toMatchObject(changedAtRequestCommit);
      expect(answer.body).not.toHaveProperty("row");
      for (const value of [old.content, old.instanceToken]) expect(JSON.stringify(answer.body)).not.toContain(value);
      notLogged(from, [old.content, old.instanceToken]);
    }, 60_000);
  });

  describe("a skill version", () => {
    /** Each writes the second version of skill `id`, or deletes the skill. */
    const writes: Record<string, (id: string) => () => Promise<Answer>> = {
      PUT: (id) => () => call(owner, "PUT", `/Memory/${id}`, skill(id, "second")),
      POST: (id) => () => call(owner, "POST", "/Memory", skill(id, "second")),
      FeedMemories: (id) => () => call(owner, "POST", "/FeedMemories", skill(id, "second")),
      DELETE: (id) => () => call(owner, "DELETE", `/Memory/${id}`),
    };
    /** What is stored for skill `id`: its first version, the live ones, the kinds of its version records and its pointers. */
    const stored = async (id: string) => ({
      first: await storedMemory(id),
      live: (await rows("Memory", "skillSubjectId", id)).filter((row) => !row.validTo),
      kinds: (await rows("InstructionVersion", "subjectId", id)).map((version) => version.kind).sort(),
      pointers: (await rows("MemoryHostSource", "memoryId", id)).length,
    });

    for (const [name, write] of Object.entries(writes)) {
      for (const [when, at] of [["earlier", "skill-close-staged"], ["earlier", AT_COMMIT], ["later", AT_COMMIT]] as const) {
        test(`${name}: a version made private by a write that started ${when} and commits at ${at} stays private, and the ${name} is stored once`, async () => {
          const id = await seedSkill();
          await insert("MemoryHostSource", pointer(id));
          const change = { visibility: "private", summary: "competing" };
          const answer = when === "earlier" ? await withEarlierWrite(at, write(id), patchOf(id, change))
            : await withLaterWrite(at, write(id), () => update("Memory", { id, ...change }), 0);
          expect(answer.status, JSON.stringify(answer.body)).toBe(200);
          const after = await stored(id);
          expect(after.first).toMatchObject({ ...change, validTo: expect.any(String) });
          expect(after.live.map((row) => [row.content, row.visibility])).toEqual(name === "DELETE" ? [] : [[`${id} second`, "private"]]);
          expect(after).toMatchObject({ kinds: name === "DELETE" ? ["create", "delete"] : ["create", "update"], pointers: 0 });
          await expectRepeats(id, name, [2]);
        }, 60_000);
      }
    }

    const replacement = async (id: string) => ({ ...(await storedMemory(id)), instanceToken: randomUUID(), summary: "replaced" });
    /** What another write leaves of the version (null: nothing) and that write. */
    const fates = [
      ["was deleted", (id: string) => ops({ operation: "delete", database: "flair", table: "Memory", ids: [id] }), null],
      ["was replaced", async (id: string) => update("Memory", await replacement(id)), { summary: "replaced", validTo: null }],
      ["went to another agent", (id: string) => update("Memory", { id, agentId: other.id }), { agentId: other.id, validTo: null }],
      ["lost its incarnation token", (id: string) => update("Memory", { id, instanceToken: null }), { instanceToken: null, validTo: null }],
      ["is no longer a skill", (id: string) => update("Memory", { id, tags: null, content: "theirs" }), { tags: null, content: "theirs", validTo: null }],
    ] as const;
    /** Skill `id` has only its first version, as the other write left it, and nothing of the refused write. */
    const expectOnly = async (id: string, left: Record<string, unknown> | null) => {
      const after = await stored(id);
      expect(after.first && { ...after.first, validTo: after.first.validTo ?? null }).toEqual(left && expect.objectContaining(left));
      expect(after.live.map((row) => row.id)).toEqual(left ? [id] : []);
      expect(after).toMatchObject({ kinds: ["create"], pointers: 1 });
    };
    for (const [name, write] of Object.entries(writes)) {
      for (const [what, compete, left] of fates) {
        test(`${name}: a version that ${what} stays as it is, nothing is stored, and the answer is 409 after one run`, async () => {
          const id = await seedSkill();
          await insert("MemoryHostSource", pointer(id));
          const answer = await withLaterWrite(AT_COMMIT, write(id), () => compete(id), 0);
          expect(answer).toMatchObject(changed);
          await expectOnly(id, left);
          expect(repeats(id, name)).toEqual([]);
        }, 60_000);
      }

      test(`${name}: a changed text of the closed version is kept, and the ${name} is stored`, async () => {
        const id = await seedSkill();
        const answer = await withLaterWrite(AT_COMMIT, write(id), () => update("Memory", { id, content: "theirs" }), 0);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const after = await stored(id);
        expect(after.first).toMatchObject({ content: "theirs", validTo: expect.any(String) });
        expect(after.live.map((row) => row.content)).toEqual(name === "DELETE" ? [] : [`${id} second`]);
        await expectRepeats(id, name, [2]);
      }, 60_000);

      test(`${name}: a change in each of the three runs is kept, the answer is 409, nothing is stored, and the same request works afterwards`, async () => {
        const id = await seedSkill();
        await insert("MemoryHostSource", pointer(id));
        const answer = await withLaterWrite(AT_COMMIT, write(id), async () => {
          for (const [value, point, next] of [["one", AT_COMMIT, "skill-close-staged"], ["two", "skill-close-staged", AT_COMMIT], ["three", AT_COMMIT, null]] as const) {
            await update("Memory", { id, subject: value });
            if (next) arm(next);
            release(point);
            if (next) await paused(next);
          }
        }, 0);
        expect(answer).toMatchObject(changed);
        const after = await stored(id);
        expect(after.first).toMatchObject({ subject: "three", summary: "stored" });
        expect(after.live.map((row) => row.id)).toEqual([id]);
        expect(after).toMatchObject({ kinds: ["create"], pointers: 1 });
        await expectRepeats(id, name, [2, 3]);
        expect((await write(id)()).status).toBe(200);
        expect(await stored(id)).toMatchObject({ kinds: name === "DELETE" ? ["create", "delete"] : ["create", "update"], pointers: 0 });
      }, 60_000);
    }

    const again = "memory-write-again";
    for (const [name, write] of Object.entries(writes)) {
      for (const [what, compete, left] of fates) test(`${name}: a version that ${what} between two runs stays as it is, nothing is stored, and the answer is 409`, async () => {
        const id = await seedSkill();
        await insert("MemoryHostSource", pointer(id));
        const answer = await withLaterWrite(AT_COMMIT, write(id), async () => {
          await update("Memory", { id, subject: "competing" });
          arm(again);
          release(AT_COMMIT);
          await paused(again);
          await compete(id);
          release(again);
        }, 0);
        expect(answer).toMatchObject(changed);
        await expectOnly(id, left && { ...left, subject: "competing" });
        await expectRepeats(id, name, [2]);
      }, 60_000);
    }

    /** Writes that name the version they close: a new id with `supersedes`, and `supersedes` alone. The logged id is the second value. */
    const superseding: Record<string, (id: string) => [run: () => Promise<Answer>, logged: string]> = {
      PUT: (id) => {
        const next = `${id}-next`;
        return [() => call(owner, "PUT", `/Memory/${next}`, { ...skill(next, "second"), supersedes: id }), next];
      },
      POST: (id) => {
        const next = `${id}-next`;
        return [() => call(owner, "POST", "/Memory", { ...skill(next, "second"), supersedes: id }), next];
      },
      FeedMemories: (id) => {
        const { id: _none, ...body } = skill(id, "second");
        return [() => call(owner, "POST", "/FeedMemories", { ...body, supersedes: id }), id];
      },
    };
    for (const [name, write] of Object.entries(superseding)) {
      for (const order of ["earlier", "later"] as const) {
        test(`${name} with supersedes: a version made private by a write that started ${order} stays private, and the ${name} is stored once`, async () => {
          const id = await seedSkill();
          const [run, logged] = write(id);
          const change = { visibility: "private", summary: "competing" };
          const answer = order === "earlier" ? await withEarlierWrite(AT_COMMIT, run, patchOf(id, change))
            : await withLaterWrite(AT_COMMIT, run, () => update("Memory", { id, ...change }), 0);
          expect(answer.status, JSON.stringify(answer.body)).toBe(200);
          const after = await stored(id);
          expect(after.first).toMatchObject({ ...change, validTo: expect.any(String) });
          expect(after.live.map((row) => [row.content, row.visibility, row.supersedes])).toEqual([[expect.stringContaining(" second"), "private", id]]);
          expect(after.kinds).toEqual(["create", "update"]);
          await expectRepeats(logged, name, [2]);
        }, 60_000);
      }

      for (const [what, compete, left] of fates) test(`${name} with supersedes: a version that ${what} between two runs stays as it is, and nothing is stored`, async () => {
        const id = await seedSkill();
        await insert("MemoryHostSource", pointer(id));
        const [run, logged] = write(id);
        const answer = await withLaterWrite(AT_COMMIT, run, async () => {
          await update("Memory", { id, subject: "competing" });
          arm(again);
          release(AT_COMMIT);
          await paused(again);
          await compete(id);
          release(again);
        }, 0);
        // The next run looks for the named version first; a POST and FeedMemories then ask for a write grant of its owner.
        expect(answer).toMatchObject(what === "was deleted" ? { status: 409, body: { error: "skill_predecessor_missing" } } : what === "went to another agent" && name !== "PUT" ? { status: 403 } : changed);
        await expectOnly(id, left && { ...left, subject: "competing" });
        await expectRepeats(logged, name, [2]);
      }, 60_000);
    }

    for (const name of ["PUT", "POST", "FeedMemories"]) test(`${name} that names no tags: a version that is an ordinary memory by the commit keeps its new text, and the answer is 409 after one run`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const { tags: _tags, trigger: _trigger, ...body } = skill(id, "second");
      const run = () => name === "PUT" ? call(owner, "PUT", `/Memory/${id}`, body) : call(owner, "POST", name === "POST" ? "/Memory" : "/FeedMemories", body);
      const answer = await withLaterWrite(AT_COMMIT, run, () => update("Memory", { id, tags: ["note"], content: "theirs" }), 0);
      expect(answer).toMatchObject(changed);
      await expectOnly(id, { tags: ["note"], content: "theirs", validTo: null });
      expect(repeats(id, name)).toEqual([]);
    }, 60_000);

    for (const [name, who] of [["PUT", owner], ["POST", owner], ["FeedMemories", owner], ["PUT", "admin"], ["POST", "admin"]] as const) for (const replaced of [false, true]) test(`${name} with supersedes and without tags${who === owner ? "" : ", by another caller"}: a version that ${replaced ? "was replaced by" : "became"} an ordinary memory between two runs stays live, and the answer is 409`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const next = `${id}-next`;
      const { tags: _tags, trigger: _trigger, ...body } = skill(next, "second");
      const run = () => call(who, name === "PUT" ? "PUT" : "POST", name === "PUT" ? `/Memory/${next}` : name === "POST" ? "/Memory" : "/FeedMemories", { ...body, supersedes: id });
      const answer = await withLaterWrite(AT_COMMIT, run, async () => {
        await update("Memory", { id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await update("Memory", { id, tags: ["note"], content: "theirs", ...(replaced ? { instanceToken: randomUUID() } : {}) });
        release(again);
      }, 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(next)).toBeNull();
      await expectOnly(id, { tags: ["note"], content: "theirs", validTo: null });
      await expectRepeats(next, name, [2]);
    }, 60_000);

    const ofSecondVersion: Record<string, (id: string) => () => Promise<Answer>> = {
      ...writes,
      "PUT by an administrator": (id) => () => call("admin", "PUT", `/Memory/${id}`, skill(id, "second")),
      "PUT with supersedes": (id) => superseding.PUT(id)[0],
    };
    for (const [name, write] of Object.entries(ofSecondVersion)) test(`${name}: a second version that is made private before the commit stays private and is closed`, async () => {
      const id = await seedSkill();
      const second = (await call(owner, "PUT", `/Memory/${id}`, skill(id, "second"))).body.id;
      const answer = await withLaterWrite(AT_COMMIT, write(second), () => update("Memory", { id: second, visibility: "private" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(second)).toMatchObject({ visibility: "private", validTo: expect.any(String) });
      expect((await stored(id)).live.map((row) => [row.content, row.visibility, row.supersedes])).toEqual(name === "DELETE" ? [] : [[expect.stringContaining(" second"), "private", second]]);
      await expectRepeats(name === "PUT with supersedes" ? `${second}-next` : second, name.split(" ")[0], [2]);
    }, 60_000);

    for (const [name, write] of Object.entries(writes)) for (const replaced of [false, true]) test(`${name}: a version that another write closed before the commit stays as it is${replaced ? ", and so does the live version stored by that write" : ""}; the answer is 409`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const theirs = `${id}-theirs`;
      const answer = await withLaterWrite(AT_COMMIT, write(id), async () => {
        await update("Memory", { id, validTo: PAST });
        if (replaced) await insert("Memory", memory(theirs, { tags: ["skill"], trigger: "when it applies", durability: "persistent", skillSubjectId: id, supersedes: id }));
      }, 0);
      const error = !replaced ? "skill_head_missing" : name === "DELETE" ? "stored_row_changed" : "skill_target_stale";
      expect(answer).toMatchObject({ status: 409, body: { error } });
      const after = await stored(id);
      expect(after).toMatchObject({ first: { validTo: PAST, summary: "stored" }, kinds: ["create"], pointers: 1 });
      expect(after.live.map((row) => row.id)).toEqual(replaced ? [theirs] : []);
      await expectRepeats(id, name, [2]);
    }, 60_000);

    for (const [name, write] of Object.entries(superseding)) for (const replaced of [false, true]) test(`${name} with supersedes: a version that another write closed before the commit stays as it is${replaced ? ", and so does the live version stored by that write" : ""}; the answer is 409`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const theirs = `${id}-theirs`;
      const [run, logged] = write(id);
      const answer = await withLaterWrite(AT_COMMIT, run, async () => {
        await update("Memory", { id, validTo: PAST });
        if (replaced) await insert("Memory", memory(theirs, { tags: ["skill"], trigger: "when it applies", durability: "persistent", skillSubjectId: id, supersedes: id }));
      }, 0);
      expect(answer).toMatchObject({ status: 409, body: { error: replaced ? "skill_predecessor_stale" : "skill_head_missing" } });
      const after = await stored(id);
      expect(after).toMatchObject({ first: { validTo: PAST, summary: "stored" }, kinds: ["create"], pointers: 1 });
      expect(after.live.map((row) => row.id)).toEqual(replaced ? [theirs] : []);
      expect(await storedMemory(`${id}-next`)).toBeNull();
      await expectRepeats(logged, name, [2]);
    }, 60_000);

    const noVector = { embedding: null, embeddingModel: null };
    test("PUT with supersedes and no vector: a version that was replaced between two runs stays live, and the answer is 409", async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const next = `${id}-next`;
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "PUT", `/Memory/${next}`, { ...skill(next, "second"), ...noVector, supersedes: id }), async () => {
        await update("Memory", { id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await update("Memory", await replacement(id));
        release(again);
      }, 0);
      expect(answer).toMatchObject(changed);
      await expectOnly(id, { summary: "replaced", subject: "competing", validTo: null });
      await expectRepeats(next, "PUT", [2]);
    }, 60_000);

    test("PUT with another text and no vector: a changed text of the closed version is kept, and the PUT is stored", async () => {
      const id = await seedSkill();
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "second"), ...noVector }), () => update("Memory", { id, content: "theirs" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const after = await stored(id);
      expect(after.first).toMatchObject({ content: "theirs", validTo: expect.any(String) });
      expect(after.live.map((row) => row.content)).toEqual([`${id} second`]);
      await expectRepeats(id, "PUT", [2]);
    }, 60_000);

    test("PUT with another text and no vector: another write stores the same text, and the next run embeds that version again in place", async () => {
      const id = await seedSkill();
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "second"), ...noVector }), () => update("Memory", { id, content: `${id} second` }), 0);
      expect(answer).toMatchObject({ status: 200, body: { id } });
      const after = await stored(id);
      expect(after.live.map((row) => [row.id, row.content])).toEqual([[id, `${id} second`]]);
      expect(after.kinds).toEqual(["create", "update"]);
      await expectRepeats(id, "PUT", [2]);
    }, 60_000);

    for (const [field, value] of [["content", "theirs"], ["visibility", "private"]] as const) test(`PUT that embeds an unchanged skill again, in place: another write's ${field} stays, and the PUT ${field === "content" ? "is refused after one run" : "is stored"}`, async () => {
      const id = await seedSkill();
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "first"), ...noVector }), () => update("Memory", { id, [field]: value }), 0);
      expect(answer).toMatchObject(field === "content" ? changed : { status: 200, body: { id } });
      const after = await stored(id);
      expect(after.first).toMatchObject({ summary: "stored", [field]: value });
      expect(after.live.map((row) => row.id)).toEqual([id]);
      expect(after.kinds).toEqual(field === "content" ? ["create"] : ["create", "update"]);
      await expectRepeats(id, "PUT", field === "content" ? [] : [2]);
    }, 60_000);

    for (const [name, write] of Object.entries(superseding)) test(`${name} with supersedes: a memory that appeared under the new id stays, the version stays live, and the answer is 409 after one run`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      const next = `${id}-next`;
      const run = name === "FeedMemories" ? () => call(owner, "POST", "/FeedMemories", { ...skill(next, "second"), supersedes: id }) : write(id)[0];
      // The version is guarded first; the new id is read after this pause.
      const answer = await withLaterWrite(AT_COMMIT, run, () => insert("Memory", memory(next, { agentId: other.id })), 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(next)).toMatchObject({ agentId: other.id, content: `${next} body` });
      await expectOnly(id, { summary: "stored", validTo: null });
      expect(repeats(next, name)).toEqual([]);
    }, 60_000);

    for (const name of ["POST", "PUT"]) test(`${name} that creates a skill with derivedFrom: refused at the commit, it does not stamp the source`, async () => {
      const [source, id] = [await seedMemory(), `skill-${randomUUID()}`];
      const body = { ...skill(id, "first"), derivedFrom: [source.id] };
      const run = () => name === "PUT" ? call(owner, "PUT", `/Memory/${id}`, body) : call(owner, "POST", "/Memory", body);
      const answer = await withLaterWrite(AT_COMMIT, run, () => insert("Memory", memory(id, { agentId: other.id })), 0);
      expect(answer).toMatchObject(changed);
      expect(await storedMemory(id)).toMatchObject({ agentId: other.id });
      expect((await rows("InstructionVersion", "subjectId", id)).length).toBe(0);
      expect((await storedMemory(source.id))?.lastReflected ?? null).toBeNull();
    }, 60_000);

    for (const form of ["id", "supersedes", "address"]) for (const when of ["the request", "its commit"]) test(`FeedMemories by ${form}: a version that was approved before ${when} keeps its verdict and is closed, and the new one has none`, async () => {
      const id = await seedSkill();
      const approve = () => update("Memory", { id, promotionStatus: "approved" });
      const { id: _none, ...body } = skill(id, "second");
      const run = () => form === "address" ? call(owner, "POST", `/FeedMemories/${id}`, body) : call(owner, "POST", "/FeedMemories", { ...body, [form]: id });
      if (when === "the request") await approve();
      const answer = when === "the request" ? await run() : await withLaterWrite(AT_COMMIT, run, approve, 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const after = await stored(id);
      expect(after.first).toMatchObject({ promotionStatus: "approved", validTo: expect.any(String) });
      expect(after.live.map((row) => [row.content, row.promotionStatus ?? null])).toEqual([[`${id} second`, null]]);
      await expectRepeats(id, "FeedMemories", when === "the request" ? [] : [2]);
    }, 60_000);

    for (const [name, path] of [["FeedMemories", () => "/FeedMemories"], ["POST", (id: string) => `/Memory/${id}`]] as const) test(`${name === "POST" ? "POST to the version's address" : name} that repeats the stored verdict: when the verdict changed before the commit, the next run refuses it, and nothing is stored`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      await update("Memory", { id, promotionStatus: "approved" });
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "POST", path(id), { ...skill(id, "second"), promotionStatus: "approved" }), () => update("Memory", { id, promotionStatus: "rejected" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(403);
      await expectOnly(id, { promotionStatus: "rejected", validTo: null });
      await expectRepeats(id, name, [2]);
    }, 60_000);

    for (const verdict of [undefined, "approved"]) test(`POST to the address of a version that was deleted between two runs: ${verdict ? "403 when the body repeats the verdict the version had" : "409"}, and nothing is stored`, async () => {
      const id = await seedSkill();
      await insert("MemoryHostSource", pointer(id));
      await update("Memory", { id, promotionStatus: "approved" });
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "POST", `/Memory/${id}`, { ...skill(id, "second"), ...(verdict ? { promotionStatus: verdict } : {}) }), async () => {
        await update("Memory", { id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await ops({ operation: "delete", database: "flair", table: "Memory", ids: [id] });
        release(again);
      }, 0);
      expect(answer).toMatchObject(verdict ? { status: 403 } : changed);
      await expectOnly(id, null);
      await expectRepeats(id, "POST", [2]);
    }, 60_000);

    for (const name of ["PUT", "POST", "FeedMemories"]) for (const named of [undefined, "shared"]) test(`${name} through a write grant that names ${named ?? "no visibility"}: a version made private before the commit stays private, ${named ? "and nothing is stored" : "and the new one is private"}`, async () => {
      await grantWrite();
      const id = await seedSkill();
      const next = `${id}-next`;
      const body = { ...skill(next, "second"), agentId: other.id, supersedes: id, ...(named ? { visibility: named } : {}) };
      const run = () => name === "PUT" ? call(other, "PUT", `/Memory/${next}`, body) : call(other, "POST", name === "POST" ? "/Memory" : "/FeedMemories", body);
      const answer = await withLaterWrite(AT_COMMIT, run, () => update("Memory", { id, visibility: "private" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(named ? 403 : 200);
      expect((await stored(id)).live.map((row) => [row.id, row.visibility])).toEqual([[named ? id : next, "private"]]);
      expect((await storedMemory(id))?.visibility).toBe("private");
      await expectRepeats(next, name, [2]);
    }, 60_000);

    test("PUT with supersedes through a write grant: a version that moves to the caller between two runs is not closed, and the answer is 409", async () => {
      await grantWrite();
      const id = await seedSkill();
      const next = `${id}-next`;
      const run = () => call(other, "PUT", `/Memory/${next}`, { ...skill(next, "second"), agentId: other.id, supersedes: id });
      const answer = await withLaterWrite(AT_COMMIT, run, async () => {
        await update("Memory", { id, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await update("Memory", { id, agentId: other.id });
        release(again);
      }, 0);
      expect(answer).toMatchObject(changed);
      expect((await stored(id)).live.map((row) => [row.id, row.agentId])).toEqual([[id, other.id]]);
      await expectRepeats(next, "PUT", [2]);
    }, 60_000);

    for (const name of ["PUT", "POST", "FeedMemories"]) {
      test(`${name} that creates a skill: a memory that appeared under its id stays, nothing else is stored, and the keyword search finds that memory only`, async () => {
        const id = `skill-${randomUUID()}`;
        const [mine, theirs] = [`mine${randomUUID().slice(0, 8)}`, `theirs${randomUUID().slice(0, 8)}`];
        const body = { ...skill(id, "first"), content: `${mine} text` };
        await untilFound(owner, mine, []);
        const run = () => name === "PUT" ? call(owner, "PUT", `/Memory/${id}`, body) : call(owner, "POST", name === "POST" ? "/Memory" : "/FeedMemories", body);
        const answer = await withLaterWrite(AT_COMMIT, run, async () => {
          await insert("Memory", memory(id, { agentId: other.id, content: `${theirs} text` }));
          await untilFound(other, theirs, [id]);
        }, 0);
        expect(answer).toMatchObject(name === "POST" ? changedAtRequestCommit : changed);
        expect(await storedMemory(id)).toMatchObject({ agentId: other.id, content: `${theirs} text` });
        expect((await rows("InstructionVersion", "subjectId", id)).length).toBe(0);
        expect(repeats(id, name)).toEqual([]);
        await untilFound(other, theirs, [id]);
        expect(await keywordHits(owner, mine)).toEqual([]);
      }, 60_000);
    }

    test("PUT that names shared: a version made private meanwhile stays private, and the new one is shared, as when the PUT arrives later", async () => {
      const id = await seedSkill();
      const answer = await withLaterWrite(AT_COMMIT, () => call(owner, "PUT", `/Memory/${id}`, { ...skill(id, "second"), visibility: "shared" }), () => update("Memory", { id, visibility: "private" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const after = await stored(id);
      expect([after.first.visibility, after.live.map((row) => row.visibility)]).toEqual(["private", ["shared"]]);
    }, 60_000);

    test("an ordinary PUT whose memory became a skill before its commit writes that skill's next version", async () => {
      const row = await seedMemory();
      const answer = await withLaterWrite(AT_COMMIT, write("PUT", row, { durability: "persistent", summary: "edited" }),
        () => update("Memory", { id: row.id, tags: ["skill"], trigger: "when it applies", skillSubjectId: row.id }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const after = await stored(row.id);
      expect(after.first).toMatchObject({ summary: "stored", validTo: expect.any(String) });
      expect(after.live.map((next) => [next.summary, next.supersedes])).toEqual([["edited", row.id]]);
      await expectRepeats(row.id, "PUT", [2]);
    }, 60_000);

    test("an ordinary PUT whose memory became a closed version of a skill before its commit is refused, and the skill's live version stays", async () => {
      const [id, row] = [await seedSkill(), await seedMemory()];
      const answer = await withLaterWrite(AT_COMMIT, write("PUT", row, { durability: "persistent", summary: "edited" }),
        () => update("Memory", { id: row.id, tags: ["skill"], trigger: "when it applies", skillSubjectId: id, validTo: PAST }), 0);
      expect(answer).toMatchObject({ status: 409, body: { error: "skill_target_stale" } });
      expect((await stored(id)).live.map((next) => next.id)).toEqual([id]);
      expect((await storedMemory(row.id))?.summary).toBe("stored");
      await expectRepeats(row.id, "PUT", [2]);
    }, 60_000);

    for (const [what, compete, left] of fates) test(`DELETE by the id of a closed version: a live version that ${what} between two runs stays as it is, and nothing is stored`, async () => {
      const id = await seedSkill();
      const second = (await call(owner, "PUT", `/Memory/${id}`, skill(id, "second"))).body.id;
      const answer = await withLaterWrite(AT_COMMIT, writes.DELETE(id), async () => {
        await update("Memory", { id: second, subject: "competing" });
        arm(again);
        release(AT_COMMIT);
        await paused(again);
        await compete(second);
        release(again);
      }, 0);
      // The next run looks for the live version first, and for a write grant of its owner.
      expect(answer).toMatchObject(what === "was deleted" ? { status: 409, body: { error: "skill_head_missing" } } : what === "went to another agent" ? { status: 403 } : changed);
      const after = await storedMemory(second);
      expect(after && { ...after, validTo: after.validTo ?? null, subject: after.subject }).toEqual(left && expect.objectContaining({ ...left, subject: "competing" }));
      expect(await stored(id)).toMatchObject({ kinds: ["create", "update"] });
      await expectRepeats(id, "DELETE", [2]);
    }, 60_000);

    test("DELETE by the id of a closed version that is deleted meanwhile: the live version stays, and the answer is 409", async () => {
      const id = await seedSkill();
      const second = await call(owner, "PUT", `/Memory/${id}`, skill(id, "second"));
      const answer = await withLaterWrite("memory-delete-head-first", writes.DELETE(id), () => ops({ operation: "delete", database: "flair", table: "Memory", ids: [id] }), 0);
      expect(answer).toMatchObject(changed);
      expect((await stored(id)).live.map((row) => row.id)).toEqual([second.body.id]);
    }, 60_000);

    test("DELETE by the id of a closed version: the live version keeps a change and is closed", async () => {
      const id = await seedSkill();
      const second = await call(owner, "PUT", `/Memory/${id}`, skill(id, "second"));
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      const answer = await withLaterWrite(AT_COMMIT, writes.DELETE(id), () => update("Memory", { id: second.body.id, visibility: "private" }), 0);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(second.body.id)).toMatchObject({ visibility: "private", validTo: expect.any(String) });
      expect(await stored(id)).toMatchObject({ live: [], kinds: ["create", "delete", "update"] });
    }, 60_000);

    for (const verb of ["PUT", "DELETE"] as const) {
      for (const order of ["earlier", "later"] as const) test(`${verb}: its close is applied again after another write opened the version, and keeps a change by a write that started ${order} and commits before that close`, async () => {
        const id = await seedSkill();
        const [confirm, retry] = verb === "PUT" ? ["skill-update-confirm", "skill-update-retry-first"] : ["skill-delete-confirm", "skill-delete-retry-first"];
        const answer = await withLaterWrite(confirm, writes[verb](id), async () => {
          await update("Memory", { id, validTo: null });
          arm("older-write");
          const older = order === "earlier" ? call("admin", "POST", "/OlderWriteProbe3524", patchOf(id, { visibility: "private" })) : null;
          if (older) await paused("older-write");
          arm(retry);
          release(confirm);
          await paused(retry);
          if (older) release("older-write");
          await (older ?? update("Memory", { id, visibility: "private" }));
          release(retry);
        }, 0);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const after = await stored(id);
        expect(after.first).toMatchObject({ visibility: "private", validTo: expect.any(String) });
        expect(after.live.map((row) => row.content)).toEqual(verb === "PUT" ? [`${id} second`] : []);
      }, 60_000);
    }

    const seedId = "skill:using-flair";
    const seedBody = (text: string) => ({ ...skill(seedId, text), agentId: "flair" });
    const seedPut = (body: object) => call("admin", "PUT", `/Memory/${encodeURIComponent(seedId)}`, body);
    const seedPost = (body: object) => call("admin", "POST", "/Memory", body);
    for (const [name, run, fields, at] of [
      ["PUT", seedPut, { content: "theirs" }, AT_COMMIT],
      ["POST", seedPost, { content: "theirs" }, AT_COMMIT],
      ["POST", seedPost, { subject: "theirs" }, AT_COMMIT],
      ["POST", seedPost, { subject: "theirs before the check" }, "memory-post-skill-staged"],
    ] as const) {
      test(`${name} of the reserved seed, written in place: another write's ${Object.keys(fields)[0]}, stored at ${at}, stays, and the answer is 409 after one run`, async () => {
        expect((await seedPut(seedBody("base"))).status).toBe(200);
        const before = await stored(seedId);
        const runs = [repeats(seedId).length, repeats(seedId, "POST").length];
        const answer = await withLaterWrite(at, () => run(seedBody("mine")), () => update("Memory", { id: seedId, ...fields }), 0);
        expect(answer).toMatchObject(name === "POST" && at === AT_COMMIT ? changedAtRequestCommit : changed);
        expect(await stored(seedId)).toMatchObject({ first: Object.assign({ content: before.first.content }, fields), kinds: before.kinds });
        expect([repeats(seedId).length, repeats(seedId, "POST").length]).toEqual(runs);
      }, 60_000);
    }

    test("PUT of the reserved seed, written in place: a changed summary is kept out of the first run, and the PUT is stored", async () => {
      const id = "skill:using-flair";
      const body = (text: string) => ({ ...skill(id, text), agentId: "flair" });
      const path = `/Memory/${encodeURIComponent(id)}`;
      expect((await call("admin", "PUT", path, body("first"))).status).toBe(200);
      const answer = await withEarlierWrite(AT_COMMIT, () => call("admin", "PUT", path, { ...body("first"), summary: "edited" }), patchOf(id, { visibility: "private" }));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(id)).toMatchObject({ visibility: "private", summary: "edited" });
      await expectRepeats(id, "PUT", [2]);
    }, 60_000);

    // The row keeps its `derivedFrom`, so these two come after the other cases of the reserved seed.
    for (const field of ["content", "subject"]) test(`POST of the reserved seed with derivedFrom, which commits on its own: another write's ${field} stays, and the POST ${field === "content" ? "is refused after one run and stamps no source" : "is stored in the next run"}`, async () => {
      const source = await seedMemory();
      expect((await seedPut(seedBody("base"))).status).toBe(200);
      const [before, from] = [await stored(seedId), serverLog().length];
      const answer = await withLaterWrite(AT_COMMIT, () => call("admin", "POST", "/Memory", { ...seedBody("mine"), derivedFrom: [source.id] }), () => update("Memory", { id: seedId, [field]: "theirs too" }), 0);
      const refused = field === "content";
      expect(answer).toMatchObject(refused ? changed : { status: 200, body: { id: seedId } });
      const after = await stored(seedId);
      expect(after.first).toMatchObject({ content: refused ? "theirs too" : `${seedId} mine`, [field]: "theirs too" });
      expect(after.kinds.length).toBe(before.kinds.length + (refused ? 0 : 1));
      expect((await storedMemory(source.id))?.lastReflected ?? null).toEqual(refused ? null : expect.any(String));
      if (!refused) await awaitLine(runLine(seedId, "POST", 2), from);
      expect(serverLog().slice(from).includes(runLine(seedId, "POST", 2))).toBe(!refused);
    }, 60_000);
  });

  test("list PUT: the elements write one after the other, and a refused one does not stop the next", async () => {
    const seeds = [await seedMemory(), await seedMemory(), await seedMemory(), await seedMemory()];
    const list = seeds.map((row, index) => putBody(row, { summary: "edited", ...(index === 2 ? { durability: "no-such" } : {}) }));
    const summaries = () => Promise.all(seeds.map(async (row) => (await storedMemory(row.id))?.summary));
    arm(AT_COMMIT);
    const pending = call("admin", "PUT", "/Memory/", list);
    await paused(AT_COMMIT);
    arm("memory-put");
    release(AT_COMMIT);
    await paused("memory-put"); // the second element
    await new Promise((resolve) => setTimeout(resolve, 700));
    const held = await summaries();
    release("memory-put");
    expect(await pending).toMatchObject({ status: 400, body: { error: "invalid_durability" } });
    expect(held).toEqual(["edited", "stored", "stored", "stored"]);
    // The refusal is answered while the element after it still writes.
    for (let i = 0; i < 50 && (await summaries())[3] !== "edited"; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await summaries()).toEqual(["edited", "edited", "stored", "edited"]);
  }, 60_000);

  for (const at of ["memory-put", staged.PUT, AT_COMMIT]) {
    test(`list PUT: a memory made private at ${at} stays private, and both elements are stored`, async () => {
      const [one, two] = [await seedMemory(), await seedMemory()];
      const answer = await withEarlierWrite(at, () => call("admin", "PUT", "/Memory/", [putBody(one, { summary: "edited" }), putBody(two, { summary: "edited" })]), patchOf(one.id, { visibility: "private" }));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await storedMemory(one.id)).toMatchObject({ visibility: "private", summary: "edited" });
      expect(await storedMemory(two.id)).toMatchObject({ visibility: "shared", summary: "edited" });
      expect(repeats(two.id)).toEqual([]);
    }, 60_000);
  }
});

test("a list PUT, whose elements share one context, updates both of its skills", async () => {
  const ids = [await seedSkill(), await seedSkill()];
  const answer = await call("admin", "PUT", "/Memory/", ids.map((id) => skill(id, "second")));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  for (const id of ids) {
    const versions = await rows("Memory", "skillSubjectId", id);
    expect(versions.filter((row) => !row.validTo).map((row) => row.content)).toEqual([`${id} second`]);
    expect(versions.filter((row) => row.validTo).map((row) => row.id)).toEqual([id]);
  }
}, 90_000);

test("a PUT whose body is not one object is refused with a named 400, and nothing is stored or changed", async () => {
  const id = `${owner.id}-${randomUUID()}`;
  const { id: known } = await seedMemory({ summary: "before" });
  const before = await storedMemory(known);
  const complete = { id, agentId: owner.id, content: "one", durability: "standard", createdAt: PAST };
  for (const [path, body] of [["/Memory", [complete]], [`/Memory/${known}`, [{ ...complete, id: known }]], [`/Memory/${known}`, null], [`/Memory/${known}`, "text"], [`/Memory/${known}`, 5]] as const) {
    const answer = await call("admin", "PUT", path, body);
    expect(answer, `${path} ${JSON.stringify(body)}`).toMatchObject({ status: 400, body: { error: "body_must_be_object" } });
  }
  expect(await rows("Memory", "id", id)).toEqual([]);
  expect(await storedMemory(known)).toEqual(before);
}, 60_000);
