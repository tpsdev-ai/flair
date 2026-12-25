/**
 * kept-start-time-3524.test.ts — flair#3524: a Memory write that is built from
 * a row its owned transaction read is staged with that transaction's start
 * time, so it is ordered below a write that started later. Mocked
 * transactions, no Harper; test/integration/older-write-guard-3524.test.ts
 * holds the PUT, the PATCH and the first close of a skill update or delete
 * on real Harper.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { databasesMock, harnessState, installMemoryHarperMock, resetHarnessState } from "../helpers/memory-search-harness";
import { withComposedWriteTransaction } from "../../resources/request-transaction.ts";

const STARTED_AT = 1_700_000_000_123;
const versions = new Map<string, any>();
const locks = new Set<string>();
(databasesMock.flair as any).InstructionVersion = {
  validate() {},
  primaryStore: {
    tryLock: (key: unknown) => { const k = JSON.stringify(key); if (locks.has(k)) return false; locks.add(k); return true; },
    unlock: (key: unknown) => locks.delete(JSON.stringify(key)),
    resetReadTxn: () => {},
  },
  async get(id: string) { return versions.get(id) ?? null; },
  async *search(query: any) {
    const rows = [...versions.values()].filter((row) => query.conditions.every((c: any) => row[c.attribute] === c.value));
    rows.sort((a, b) => Number(b.version) - Number(a.version));
    yield* rows.slice(0, query.limit ?? rows.length);
  },
  async create(row: any, shared: any) { shared.transaction.staged.push(() => versions.set(row.id, { ...row })); },
};
const { Memory } = await installMemoryHarperMock();
const { patchMemoryWithLock, putMemoryWithLock } = await import("../../resources/Memory.ts");
const { withMemoryWriteLock } = await import("../../resources/memory-write-lock.ts");
const { withLockedMemoryTransaction } = await import("../../resources/memory-write-transaction.ts");
const table = databasesMock.flair.Memory as any;
const BaseMemory = Object.getPrototypeOf(Memory);

/** Every staged Memory write: its row, whether it closes the row, and its transaction's time. */
let staged: Array<{ id: string; closes: boolean; time: number | undefined }> = [];
/** Closes to stage without effect, as Harper drops one that lost to a newer write. */
let closesToDrop = 0;
let spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  resetHarnessState();
  versions.clear(); locks.clear();
  staged = []; closesToDrop = 0;
  harnessState.snapshotTimestamp = STARTED_AT;
  const put = table.put.bind(table);
  const patch = BaseMemory.prototype.patch;
  spies = [
    spyOn(table, "put").mockImplementation(async (row: any, ctx: any) => {
      const closes = typeof row.validTo === "string";
      staged.push({ id: row.id, closes, time: ctx?.transaction?.timestamp });
      if (closes && closesToDrop-- > 0) {
        ctx.transaction.addWrite({ key: row.id, store: table.primaryStore, chainsStagedState: true, commit() {}, stored: () => table.primaryStore.getEntry(row.id) });
        return { ...row };
      }
      return put(row, ctx);
    }),
    spyOn(BaseMemory.prototype, "patch").mockImplementation(async function (this: any, content: any) {
      const id = content?.id ?? this.getId();
      staged.push({ id, closes: false, time: this.getContext()?.transaction?.timestamp });
      return patch.call(this, { ...content, id });
    }),
  ];
});
afterEach(() => { for (const spy of spies) spy.mockRestore(); });

const operator = () => ({ request: { tpsAgent: "admin", tpsAgentIsAdmin: true, headers: new Headers({ authorization: "Basic ok" }) } });
function writer(id: string, ctx: any = operator()): any {
  const resource = new (Memory as any)();
  resource.getId = () => id;
  resource.getContext = () => ctx;
  return resource;
}
const stored = (id: string, fields: Record<string, unknown> = {}) => {
  const row = {
    id, agentId: "owner", content: "text", durability: "persistent", visibility: "shared", archived: false,
    createdAt: "2020-01-01T00:00:00.000Z", instanceToken: "token", ...fields,
  };
  harnessState.memoryStore.set(id, row);
  return row;
};
const skill = (id: string) => stored(id, { tags: ["skill"], trigger: "when it applies", skillSubjectId: id });
const body = (id: string) => ({ id, agentId: "owner", content: "edited", durability: "persistent" });
const refusal = async (result: any) => (result instanceof Response && result.status >= 300 ? `${result.status} ${await result.text()}` : null);

test("a PUT stages its row at the start time of its transaction", async () => {
  stored("m1");
  expect(await refusal(await writer("m1").put(body("m1")))).toBeNull();
  expect(staged).toEqual([{ id: "m1", closes: false, time: STARTED_AT }]);
});

test("a PATCH stages its fields at the start time of its transaction", async () => {
  stored("m1");
  expect(await refusal(await writer("m1").patch({ summary: "edited" }))).toBeNull();
  expect(staged).toEqual([{ id: "m1", closes: false, time: STARTED_AT }]);
});

test("a PUT composed into its caller's transaction leaves that transaction's time as it is", async () => {
  stored("m1");
  const ctx = operator();
  expect(await refusal(await withComposedWriteTransaction(ctx, () => writer("m1", ctx).put(body("m1"))))).toBeNull();
  expect(staged).toEqual([{ id: "m1", closes: false, time: undefined }]);
});

for (const [verb, write, content] of [["PUT", putMemoryWithLock, body("m1")], ["PATCH", patchMemoryWithLock, { summary: "edited" }]] as const) {
  test(`a checked ${verb} leaves the time of its locked transaction as it is`, async () => {
    stored("m1");
    const outcome = await withMemoryWriteLock(table.primaryStore, ["m1"], (held) =>
      withLockedMemoryTransaction(held, operator(), (tx) => write(held, tx, { id: "m1", content })), { phase: "test" });
    expect(outcome).toMatchObject({ kind: "done", value: { kind: "committed" } });
    expect(staged).toEqual([{ id: "m1", closes: false, time: undefined }]);
  });
}

test("the elements of a list PUT, which share one context, keep the time Harper gives them", async () => {
  stored("m1"); skill("s1");
  const ctx = { ...operator(), method: "PUT" };
  const element = (id: string) => (Memory as any).getResource({ id }, ctx, { async: true });
  closesToDrop = 1; // so the skill update applies its close again
  expect(await refusal(await (await element("m1")).put(body("m1")))).toBeNull();
  expect(await refusal(await (await element("s1")).put({ ...body("s1"), trigger: "when it applies", tags: ["skill"] }))).toBeNull();
  expect(staged).toEqual([
    { id: "m1", closes: false, time: undefined },
    { id: expect.any(String), closes: false, time: undefined },
    { id: "s1", closes: true, time: undefined }, { id: "s1", closes: true, time: undefined },
  ]);
  expect(harnessState.memoryStore.get("s1")?.validTo).toBeString();
});

test("a skill create, which closes no row, keeps the time Harper gives it", async () => {
  expect(await refusal(await writer("s1").put({ ...body("s1"), trigger: "when it applies", tags: ["skill"] }))).toBeNull();
  expect(staged).toEqual([{ id: "s1", closes: false, time: undefined }]);
});

for (const verb of ["update", "delete"] as const) {
  const run = () => verb === "update"
    ? writer("s1").put({ ...body("s1"), trigger: "when it applies", tags: ["skill"] })
    : writer("s1").delete("s1");

  test(`a skill ${verb} stages its close at the start time of its transaction`, async () => {
    skill("s1");
    expect(await refusal(await run())).toBeNull();
    expect(staged.filter((write) => write.closes)).toEqual([{ id: "s1", closes: true, time: STARTED_AT }]);
    expect(harnessState.memoryStore.get("s1")?.validTo).toBeString();
  });

  test(`a skill ${verb} applies a close that lost again, at the start time of that attempt`, async () => {
    skill("s1");
    closesToDrop = 1;
    expect(await refusal(await run())).toBeNull();
    expect(staged.filter((write) => write.closes)).toEqual([
      { id: "s1", closes: true, time: STARTED_AT }, { id: "s1", closes: true, time: STARTED_AT },
    ]);
    expect(harnessState.memoryStore.get("s1")?.validTo).toBeString();
  });
}
