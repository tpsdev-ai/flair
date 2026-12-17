// flair#3310 — the dropped-removal evidence line decides nothing.
//
// A Memory DELETE whose removal never lands answers 409 `delete_not_applied`
// and compensates. The attempted diagnostic log must not change that outcome
// when the store read fails, when the store exposes no `getEntry`, or when the
// logger itself throws. The harness models a dropped removal the way
// memory-delete-bm25.test.ts does: the row delete returns true without
// removing the row, so every attempt is compensated.
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  databasesMock,
  harnessState,
  installMemoryHarperMock,
  resetHarnessState,
} from "../helpers/memory-search-harness";
import { memoryLockDouble } from "../helpers/memory-lock-double";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;

const warnings: string[] = [];
const logger = { warn: (message: string) => { warnings.push(message); } };
const { Memory, _resetLocalInstanceIdCacheForTests } = await installMemoryHarperMock({ logger });

const memoryStore = harnessState.memoryStore;
const pointerStore = harnessState.pointerStore;
const basePrimaryStore = (databasesMock.flair.Memory as any).primaryStore;
const baseHistoryTable = (databasesMock.flair as any).MemoryDeletionHistory;
const defaultWarn = logger.warn;

function memoryWithContext(ctx: any) {
  const resource: any = new (Memory as any)();
  resource.getContext = () => ctx;
  return resource;
}

function seedMemory(id: string) {
  const row = {
    id,
    agentId: "agent-a",
    content: "delete-evidence unit body, long enough for the gate.",
    contentHash: "h",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "shared",
    durability: "persistent",
    instanceToken: `tok-${id}`,
  };
  memoryStore.set(id, row);
  return row;
}

function seedPointer(row: any) {
  const pointer = {
    memoryId: row.id,
    hostSource: JSON.stringify({ v: 1, host: "host-a", kind: "run", id: "run-a" }),
    scopeAtWrite: null,
    authorId: row.agentId,
    memoryInstanceToken: row.instanceToken,
    receivedAt: row.createdAt,
  };
  pointerStore.set(row.id, pointer);
  return pointer;
}

/** The deletion-history table model memory-delete-bm25.test.ts uses; it counts
 *  the compensation's removals and proves the records are gone. */
function installHistoryTable() {
  const historyTable = (databasesMock.flair as any).MemoryDeletionHistory;
  let removed = 0;
  (databasesMock.flair as any).MemoryDeletionHistory = {
    put: historyTable.put,
    get: async (id: string) => harnessState.deletionStore.get(id) ?? null,
    delete: async (id: string, ctx: any) => {
      expect(harnessState.deletionStore.has(id)).toBe(true);
      ctx.transaction.staged.push(() => {
        harnessState.deletionStore.delete(id);
        removed++;
      });
      return true;
    },
  };
  return () => removed;
}

beforeEach(() => {
  resetHarnessState();
  _resetLocalInstanceIdCacheForTests();
  warnings.length = 0;
  (databasesMock.flair.Memory as any).primaryStore = basePrimaryStore;
  (databasesMock.flair as any).MemoryDeletionHistory = baseHistoryTable;
  (logger as any).warn = defaultWarn;
});

describe("flair#3310 — dropped-removal evidence never changes the DELETE outcome", () => {
  const cases: Array<{ name: string; expectLine: string | null; timestamp?: number; setup(): void }> = [
    {
      name: "the store read throws",
      expectLine: "storedVersion=unknown uncached=unreadable",
      setup() {
        const lock = memoryLockDouble();
        (databasesMock.flair.Memory as any).primaryStore = {
          ...lock,
          getEntry: () => { throw new Error("store read failed"); },
        };
      },
    },
    {
      name: "the store has no getEntry",
      expectLine: "storedVersion=unknown uncached=unreadable",
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = memoryLockDouble();
      },
    },
    {
      name: "the logger throws",
      expectLine: null as string | null,
      setup() {
        (logger as any).warn = () => { throw new Error("logger failed"); };
      },
    },
    {
      name: "getEntry resolves undefined",
      expectLine: "storedVersion=unknown uncached=absent",
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = {
          ...memoryLockDouble(),
          getEntry: async () => undefined,
        };
      },
    },
    {
      name: "the stored entry's version is NaN",
      expectLine: "storedVersion=unknown uncached=present",
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = {
          ...memoryLockDouble(),
          getEntry: async () => ({ version: Number.NaN }),
        };
      },
    },
    {
      name: "the stored entry's version is Infinity",
      expectLine: "storedVersion=unknown uncached=present",
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = {
          ...memoryLockDouble(),
          getEntry: async () => ({ version: Number.POSITIVE_INFINITY }),
        };
      },
    },
    {
      name: "the attempt transaction carries no timestamp",
      expectLine: "txnTime=unknown ",
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = {
          ...memoryLockDouble(),
          getEntry: async () => ({ version: 7 }),
        };
      },
    },
    {
      name: "the attempt transaction carries a timestamp",
      expectLine: "txnTime=12345 storedVersion=7 uncached=present",
      timestamp: 12345,
      setup() {
        (databasesMock.flair.Memory as any).primaryStore = {
          ...memoryLockDouble(),
          getEntry: async () => ({ version: 7 }),
        };
      },
    },
  ];

  for (const testCase of cases) {
    it(`answers 409 and compensates when ${testCase.name}`, async () => {
      testCase.setup();
      const row = seedMemory("mem-dropped");
      const pointer = seedPointer(row);
      const removals = installHistoryTable();
      let attempts = 0;
      const dropped = spyOn(databasesMock.flair.Memory, "delete").mockImplementation(async (_id: any, ctx: any) => {
        attempts++;
        if (testCase.timestamp !== undefined && ctx?.transaction) ctx.transaction.timestamp = testCase.timestamp;
        return true;
      });
      try {
        const res = await memoryWithContext({ request: { tpsAgent: "agent-a" } }).delete(row.id);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("delete_not_applied");
        expect(attempts).toBe(3);
        expect(removals()).toBe(3);
        expect(harnessState.deletionStore.size).toBe(0);
        expect(memoryStore.get(row.id)).toEqual(row);
        expect(pointerStore.get(row.id)).toEqual(pointer);
        if (testCase.expectLine !== null) {
          expect(warnings.length).toBe(3);
          for (const line of warnings) {
            expect(line).toContain(testCase.expectLine);
          }
        }
      } finally {
        dropped.mockRestore();
      }
    });
  }

  it("answers 409, compensates, and releases the delete lock when getEntry times out", async () => {
    const lock = memoryLockDouble();
    let getEntryCalls = 0;
    let sawHeldLock = false;
    let rejectLate: ((err: Error) => void) | undefined;
    (databasesMock.flair.Memory as any).primaryStore = {
      ...lock,
      getEntry: (_id: string, opts?: { uncachedRead?: boolean; async?: boolean }) => {
        getEntryCalls++;
        if (lock.held.has(JSON.stringify(["memory", "mem-timeout-3334"]))) sawHeldLock = true;
        if (!opts?.async) return { version: 99 };
        return new Promise((_resolve, reject) => { rejectLate = reject; });
      },
    };
    const row = seedMemory("mem-timeout-3334");
    const pointer = seedPointer(row);
    const removals = installHistoryTable();
    let attempts = 0;
    const dropped = spyOn(databasesMock.flair.Memory, "delete").mockImplementation(async (_id: any, ctx: any) => {
      attempts++;
      if (ctx?.transaction) ctx.transaction.timestamp = 12345;
      return true;
    });
    try {
      const res = await memoryWithContext({ request: { tpsAgent: "agent-a" } }).delete(row.id);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("delete_not_applied");
      expect(attempts).toBe(3);
      expect(removals()).toBe(3);
      expect(getEntryCalls).toBe(3);
      expect(sawHeldLock).toBe(true);
      expect(harnessState.deletionStore.size).toBe(0);
      expect(memoryStore.get(row.id)).toEqual(row);
      expect(pointerStore.get(row.id)).toEqual(pointer);
      expect(lock.held.size).toBe(0);
      expect(warnings.length).toBe(3);
      for (const line of warnings) {
        expect(line).toContain("storedVersion=unknown uncached=unreadable");
      }
      rejectLate?.(new Error("late store failure"));
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      dropped.mockRestore();
    }
  }, 10_000);
});
