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
 * Every case checks the answer and the stored rows.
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
/** The pause ended because the test released it, not because it ran out. */
const releasedByTest = (point: string) => expect(readFileSync(marker("released", point), "utf8"), point).toBe("go");

/** Hold `run` at `point`, commit `compete` (which starts later), hold 11 s more, then let `run` finish. */
async function withLaterWrite(point: string, run: () => Promise<Answer>, compete: () => Promise<unknown>): Promise<Answer> {
  arm(point);
  const pending = run();
  try {
    await paused(point);
    await compete();
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
  } finally {
    release(point);
  }
  const answer = await pending;
  releasedByTest(point);
  return answer;
}

/** Start `older` first and hold it before its commit; hold `run` at `point`, commit `older`, then let `run` finish.
 *  `newer` commits while `older` is held and before `run` starts: Harper then merges `older` into the newer row, whose version stays. */
async function withEarlierWrite(point: string, run: () => Promise<Answer>, older: Record<string, unknown>, newer?: () => Promise<unknown>): Promise<Answer> {
  arm("older-write");
  const competing = call("admin", "POST", "/OlderWriteProbe3524", older);
  let pending: Promise<Answer> | undefined;
  try {
    await paused("older-write");
    await newer?.();
    arm(point);
    pending = run();
    await paused(point);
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
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  for (const url of [harper.httpURL, harper.opsURL]) {
    if (PROTECTED_PORTS.has(new URL(url).port)) throw new Error(`refusing to run against ${url}: not this test's instance`);
  }
  for (const who of [owner, other]) {
    await insert("Agent", { id: who.id, name: who.id, role: "agent", publicKey: who.publicKey, createdAt: PAST });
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

  test("PUT: a memory made private stays private, and the answer is 409", async () => {
    const { id, content } = await seedMemory();
    const answer = await withLaterWrite("memory-put", () => call(owner, "PUT", `/Memory/${id}`, { id, agentId: owner.id, content, durability: "standard" }), () => update("Memory", { id, visibility: "private" }));
    expect(answer).toMatchObject({ status: 409, body: { error: "stored_row_changed" } });
    expect((await storedMemory(id))?.visibility).toBe("private");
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
