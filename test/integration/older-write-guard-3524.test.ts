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
}, HARPER_START_BUDGET_MS);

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
    expect(line.slice(line.indexOf("[Memory] ")).trimEnd()).toBe(`[Memory] ${verb} ${id}: a stored row changed before the commit; run ${run}`);
    return run;
  });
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
        expect(repeats(row.id, verb)).toEqual([2]);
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
      expect(repeats(row.id, verb)).toEqual([2]);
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
      expect(repeats(row.id, verb)).toEqual([2]);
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
      expect(repeats(row.id, verb)).toEqual([2, 3]);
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
    expect(repeats(row.id)).toEqual([2]);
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
    expect(repeats(row.id)).toEqual([2, 3]);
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
    expect(repeats(row.id, "PATCH")).toEqual([2, 3]);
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
      expect(repeats(body.id)).toEqual([2]);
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
      expect(repeats(target.id)).toEqual([2]);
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
        expect(repeats(target.id)).toEqual(changes.map((_, index) => index + 2));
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
          expect(repeats(target.id)).toEqual([2]);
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
