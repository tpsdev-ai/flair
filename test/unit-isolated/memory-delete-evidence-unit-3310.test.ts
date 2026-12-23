// A failed diagnostic follows cleanup. An unusable pin refuses before staging.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  databasesMock,
  harnessState,
  installMemoryHarperMock,
  mockTransaction,
  resetHarnessState,
} from "../helpers/memory-search-harness";
import { memoryLockDouble } from "../helpers/memory-lock-double";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;

const warnings: string[] = [];
const logger = { warn: (message: string) => { warnings.push(message); } };
const { Memory, _resetLocalInstanceIdCacheForTests } = await installMemoryHarperMock({ logger });
const { logDroppedRemoval } = await import("../../resources/memory-delete-diagnostics.ts");
const { Memory: memory, MemoryHostSource: pointers } = databasesMock.flair;
const basePointerStore = pointers.primaryStore;
const search = pointers.search;
const earlyMessage = "Memory row removal could not be confirmed";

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
    primaryStore: historyTable.primaryStore,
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

afterEach(() => {
  (globalThis as any).transaction = mockTransaction;
  pointers.primaryStore = basePointerStore;
  pointers.search = search;
});

function remove(id: string) {
  return memoryWithContext({ request: { tpsAgent: "agent-a" } }).delete(id);
}

function droppedRemoval() {
  const stage = memory.delete;
  return spyOn(memory, "delete").mockImplementation(async (id, ctx) => {
    await stage(id, ctx);
    ctx.transaction.staged.pop();
    return true;
  });
}

describe("flair#3310 — diagnostics after a dropped removal", () => {
  for (const [name, diagnostic, expected] of [
    ["read throws", () => { throw new Error("unreadable"); }, "unreadable"],
    ["read returns undefined", () => undefined, "absent"],
    ["read returns NaN", () => ({ version: NaN }), "present"],
    ["read returns Infinity", () => ({ version: Infinity }), "present"],
    ["logger throws", () => ({ version: 5 }), null],
  ] as const) {
    it(`compensates before diagnostics when the ${name}`, async () => {
      const row = seedMemory("mem-dropped");
      const pointer = seedPointer(row);
      const removals = installHistoryTable();
      const counts: number[] = [];
      (memory as any).primaryStore = {
        ...memoryLockDouble(),
        getEntry: (_id: string, options: any) => {
          if (!options.async) return { version: 5, nodeId: 0 };
          counts.push(removals());
          return diagnostic();
        },
      };
      if (expected === null) logger.warn = () => { throw new Error("logger failed"); };
      const dropped = droppedRemoval();
      try {
        const res = await remove(row.id);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("delete_not_applied");
        expect(dropped).toHaveBeenCalledTimes(3);
        expect(counts).toEqual([1, 2, 3]);
        if (expected !== null) {
          expect(warnings).toHaveLength(3);
          warnings.forEach((line, index) => {
            expect(line).toContain(`id=${row.id} attempt=${index + 1}/3`);
            expect(line).toContain("txnTime=5 storedVersion=unknown");
            expect(line).toContain(`uncached=${expected}`);
          });
        }
        expect(harnessState.deletionStore.size).toBe(0);
        expect(memoryStore.get(row.id)).toEqual(row);
        expect(pointerStore.get(row.id)).toEqual(pointer);
      } finally {
        dropped.mockRestore();
      }
    });
  }

  it("logs an unreadable diagnostic for a store without getEntry", async () => {
    await logDroppedRemoval("missing", 1, 5, { primaryStore: {}, logger });
    expect(warnings[0]).toContain("storedVersion=unknown uncached=unreadable");
  });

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
        if (!opts?.async) return { version: 1, nodeId: 0 };
        return new Promise((_resolve, reject) => { rejectLate = reject; });
      },
    };
    const row = seedMemory("mem-timeout-3334");
    const pointer = seedPointer(row);
    const removals = installHistoryTable();
    const dropped = droppedRemoval();
    try {
      const res = await memoryWithContext({ request: { tpsAgent: "agent-a" } }).delete(row.id);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("delete_not_applied");
      expect(dropped).toHaveBeenCalledTimes(3);
      expect(removals()).toBe(3);
      expect(getEntryCalls).toBe(9);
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

function onTransaction(change: (txn: any, ctx: any) => void) {
  (globalThis as any).transaction = (ctx: any, cb: any) => mockTransaction(ctx, txn => {
    change(txn, ctx);
    return cb(txn);
  });
}

async function refusedBeforeStaging() {
  const row = seedMemory("unusable");
  const pointer = seedPointer(row);
  const calls = [spyOn(memory, "delete"), spyOn(pointers, "delete"), spyOn(baseHistoryTable, "put")];
  try {
    const response = await remove(row.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "delete_not_applied", message: earlyMessage });
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(memoryStore.get(row.id)).toEqual(row);
    expect(pointerStore.get(row.id)).toEqual(pointer);
    expect(harnessState.deletionStore.size).toBe(0);
    expect(warnings).toEqual([]);
  } finally {
    for (const call of calls) call.mockRestore();
  }
}

describe("flair#3508 — pin inputs", () => {
  for (const [name, change] of [
    ["missing transaction", (_txn: any, ctx: any) => { ctx.transaction = undefined; }],
    ["missing read method", (txn: any) => { delete txn.getReadTxn; }],
    ["undefined handle", (txn: any) => { txn.getReadTxn = () => undefined; }],
    ["disabled snapshot", (txn: any) => { txn.getReadTxn().snapshotDisabled = true; }],
    ["changed handle", (txn: any) => {
      const snapshot = txn.getReadTxn();
      const changed = { ...snapshot };
      const read = memory.primaryStore.getEntry;
      (memory as any).primaryStore = { ...basePrimaryStore, getEntry(id: string, opts: any) {
        txn.getReadTxn = () => changed;
        return read(id, opts);
      } };
    }],
  ] as const) {
    it(`refuses before staging with a ${name}`, async () => {
      onTransaction(change);
      await refusedBeforeStaging();
    });
  }

  it("refuses a changed handle on the pointer table", async () => {
    const handle = spyOn(pointers, "_readTxnForContext").mockReturnValue({});
    try {
      await refusedBeforeStaging();
    } finally {
      handle.mockRestore();
    }
  });

  it("refuses an unavailable pointer search even with an empty pointer store", async () => {
    (pointers as any).search = undefined;
    const row = seedMemory("absent-pointer");
    const response = await remove(row.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "delete_not_applied", message: earlyMessage });
    expect(memoryStore.get(row.id)).toEqual(row);
    expect(harnessState.deletionStore.size).toBe(0);
  });

  it("refuses an unavailable pointer search", async () => {
    (pointers as any).search = undefined;
    await refusedBeforeStaging();
  });

  it("refuses a failed pointer search", async () => {
    pointers.search = () => { throw new Error("failed"); };
    await refusedBeforeStaging();
  });

  for (const table of [memory, pointers]) {
    for (const invalid of ["missing", "throws", undefined, null, -1, 0, NaN, Infinity, 8.64e15, Number.MAX_SAFE_INTEGER]) {
      it(`refuses ${table.name} version ${invalid} before staging`, async () => {
        harnessState.memoryVersions.set("unusable", 5);
        (table as any).primaryStore = {
          ...table.primaryStore,
          getEntry: invalid === "missing" ? undefined : () => {
            if (invalid === "throws") throw new Error("unavailable");
            return invalid === undefined ? undefined : { version: invalid };
          },
        };
        await refusedBeforeStaging();
      });
    }
    it(`accepts the predecessor of Harper's limit for ${table.name}`, async () => {
      const row = seedMemory("valid-upper");
      seedPointer(row);
      const versions = table === memory ? harnessState.memoryVersions : harnessState.pointerVersions;
      versions.set(row.id, 8.64e15 - 1);
      expect(await remove(row.id)).toBe(true);
      expect(memoryStore.has(row.id)).toBe(false);
      expect(pointerStore.has(row.id)).toBe(false);
      expect(harnessState.deletionStore.size).toBe(1);
    });
  }
});

describe("flair#3508 — exact snapshot maximum and staged targets", () => {
  for (const [memoryVersion, pointerVersion] of [[42, 77], [77, 42], [77, null]] as const) {
    it(`pins Memory ${memoryVersion} and pointer ${pointerVersion} to 77`, async () => {
      const row = seedMemory("snapshot");
      const pointer = pointerVersion === null ? undefined : seedPointer(row);
      harnessState.memoryVersions.set(row.id, memoryVersion);
      if (pointerVersion !== null) harnessState.pointerVersions.set(row.id, pointerVersion);
      const replacement = { ...row, content: "replacement" };
      const removals = installHistoryTable();
      const read = basePrimaryStore.getEntry;
      let attempt: any;
      let memoryHandle: any;
      let pointerHandle: any;
      (memory as any).primaryStore = { ...basePrimaryStore, getEntry(id: string, options: any) {
        if (!attempt) {
          memoryHandle = options.transaction;
          memoryStore.set(id, replacement);
          harnessState.memoryVersions.set(id, 78);
        }
        return read(id, options);
      } };
      pointers.primaryStore = { ...basePointerStore, getEntry(id, options) {
        if (!attempt) pointerHandle = options?.transaction;
        return basePointerStore.getEntry(id, options);
      } };
      const get = spyOn(memory, "get");
      const pointerSearch = spyOn(pointers, "search");
      const stage = memory.delete;
      const deletion = spyOn(memory, "delete").mockImplementation(async (id, ctx) => {
        attempt = ctx.transaction;
        return stage(id, ctx);
      });
      try {
        const res = await remove(row.id);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "delete_not_applied", message: earlyMessage });
        expect(deletion).toHaveBeenCalledTimes(1);
        const attemptContext = deletion.mock.calls[0][1];
        expect((get.mock.calls[0] as any[])[1]).toBe(attemptContext);
        expect((pointerSearch.mock.calls[0] as any[])[1]).toBe(attemptContext);
        expect(attempt.timestamp).toBe(77);
        expect(memoryHandle).toBe(attempt.getReadTxn());
        expect(pointerHandle).toBe(memoryHandle);
        expect(attempt.writes.map((w: any) => [w.store, w.key])).toEqual([
          [memory.primaryStore, row.id],
          ...(pointer ? [[pointers.primaryStore, row.id]] : []),
          [baseHistoryTable.primaryStore, expect.any(String)],
        ]);
        expect(removals()).toBe(1);
        expect(memoryStore.get(row.id)).toEqual(replacement);
        expect(pointerStore.get(row.id)).toEqual(pointer);
        expect(harnessState.deletionStore.size).toBe(0);
      } finally {
        get.mockRestore();
        pointerSearch.mockRestore();
        deletion.mockRestore();
      }
    });
  }
});

describe("flair#3508 — staged write census", () => {
  for (const [name, inject] of [
    ["unread row", (t: any) => t.writes.push({ ...t.writes[0], key: "unread" })],
    ["unknown store", (t: any) => t.writes.push({ ...t.writes[0], store: {} })],
    ["missing store", (t: any) => { delete t.writes[0].store; }],
    ["numeric key", (t: any) => { t.writes[0].key = 1; }],
    ["unrecognized operation", (t: any) => { delete t.writes[0].commit; }],
    ["put in place of delete", (t: any) => { t.writes[0].pendingChanges = {}; }],
    ["duplicate", (t: any) => t.writes.push(t.writes[0])],
    ["wrong history key", (t: any) => { t.writes[2].key = "other"; }],
    ["wrong history key without pendingChanges", (t: any) => { delete t.writes[2].pendingChanges; t.writes[2].key = "other"; }],
    ["history patch", (t: any) => { t.writes[2].fullUpdate = false; }],
    ["history delete", (t: any) => { delete t.writes[2].pendingChanges; delete t.writes[2].fullUpdate; }],
    ["wrong history store with pendingChanges", (t: any) => { t.writes[2].store = {}; }],
    ["wrong history store without pendingChanges", (t: any) => { t.writes[2].store = {}; delete t.writes[2].pendingChanges; }],
    ["wrong pendingChanges.id", (t: any) => { t.writes[2].pendingChanges.id = "other"; }],
    ["wrong pendingChanges.memoryId", (t: any) => { t.writes[2].pendingChanges.memoryId = "other"; }],
    ["undefined pendingChanges", (t: any) => { t.writes[2].pendingChanges = undefined; }],
    ["legacy Memory put in place of delete", (t: any) => { t.writes[0].fullUpdate = true; }],
    ["non-chaining operation", (t: any) => { t.writes[0].chainsStagedState = false; }],
    ["mismatched history identity", (t: any) => { t.writes[2].pendingChanges = { id: "other", memoryId: "other" }; }],
    ["other history", (t: any) => t.writes.push({ ...t.writes[2], key: "old" })],
    ["missing writes", (t: any) => { delete t.writes; }],
    ["empty writes", (t: any) => { t.writes = []; }],
    ["missing Memory", (t: any) => t.writes.shift()],
    ["missing pointer", (t: any) => t.writes.splice(1, 1)],
    ["missing history", (t: any) => t.writes.pop()],
    ["changed timestamp", (t: any) => { t.timestamp++; }],
    ["changed transaction", (t: any, ctx: any) => { ctx.transaction = { ...t }; }],
    ["unread chained write", (t: any) => { t.next = { writes: [], next: { writes: [{ ...t.writes[0], key: "unread" }] } }; }],
    ["cycle", (t: any) => { t.next = t; }],
  ] as const) {
    it(`aborts on ${name}`, async () => {
      const row = seedMemory("census");
      const pointer = seedPointer(row);
      const put = baseHistoryTable.put;
      let attempt: any;
      const history = spyOn(baseHistoryTable, "put").mockImplementation(async (entry: any, ctx: any) => {
        await put(entry, ctx);
        attempt = ctx.transaction;
        inject(attempt, ctx);
      });
      try {
        await expect(remove(row.id)).rejects.toThrow("Memory delete:");
        expect(attempt.aborted).toBe(true);
        expect(memoryStore.get(row.id)).toEqual(row);
        expect(pointerStore.get(row.id)).toEqual(pointer);
        expect(harnessState.deletionStore.size).toBe(0);
      } finally {
        history.mockRestore();
      }
    });
  }

  it("accepts a history insert with no pendingChanges field", async () => {
    const row = seedMemory("legacy-shape");
    seedPointer(row);
    const put = baseHistoryTable.put;
    const history = spyOn(baseHistoryTable, "put").mockImplementation(async (entry: any, ctx: any) => {
      await put(entry, ctx);
      delete ctx.transaction.writes[2].pendingChanges;
    });
    try {
      await expect(remove(row.id)).resolves.toBe(true);
      expect(memoryStore.get(row.id)).toBeUndefined();
      expect(pointerStore.get(row.id)).toBeUndefined();
      expect(harnessState.deletionStore.size).toBe(1);
    } finally {
      history.mockRestore();
    }
  });

  it("rejects a history id already in use", async () => {
    const row = seedMemory("collision");
    const get = spyOn(baseHistoryTable, "get").mockReturnValue({ memoryId: "previous" });
    try {
      await expect(remove(row.id)).rejects.toThrow("history id already stored");
      expect(memoryStore.get(row.id)).toEqual(row);
      expect(harnessState.deletionStore.size).toBe(0);
    } finally {
      get.mockRestore();
    }
  });

  it("aborts an unexpected write on an unpinned early return", async () => {
    const row = seedMemory("early");
    onTransaction(txn => {
      txn.writes.push({ store: memory.primaryStore, key: row.id });
      txn.staged.push(() => memoryStore.delete(row.id));
      delete txn.getReadTxn;
    });
    await expect(remove(row.id)).rejects.toThrow("unexpected staged write");
    expect(memoryStore.get(row.id)).toEqual(row);
  });
});

describe("flair#3508 — unconfirmed removal", () => {
  for (const [scenario, status, error] of [
    ["unknown version", 409, "delete_not_applied"],
    ["late owner", 409, "owner_changed"],
    ["new token", 409, "stored_row_changed"],
    ["history cleanup", 500, "delete_compensation_failed"],
    ["pointer restoration", 500, "delete_compensation_failed"],
  ] as const) {
    it(`refuses without retry on ${scenario}`, async () => {
      const row = seedMemory("unconfirmed");
      const pointer = seedPointer(row);
      harnessState.memoryVersions.set(row.id, 5);
      const replacement = {
        ...row, content: "replaced",
        ...(scenario === "late owner" && { agentId: "agent-b" }),
        ...(scenario === "new token" && { instanceToken: "new" }),
      };
      installHistoryTable();
      if (scenario === "history cleanup") (databasesMock.flair as any).MemoryDeletionHistory.delete = async () => true;
      if (scenario === "pointer restoration") harnessState.failNextPointerPut = true;
      if (scenario === "unknown version") {
        (memory as any).primaryStore = { ...basePrimaryStore, getEntry(id: string, opts: any) {
          if (!opts.transaction) throw new Error("unknown");
          return basePrimaryStore.getEntry(id, opts);
        } };
      }
      const stage = memory.delete;
      const removal = spyOn(memory, "delete").mockImplementation(async (id, ctx) => {
        const result = await stage(id, ctx);
        memoryStore.set(id, replacement);
        harnessState.memoryVersions.set(id, 6);
        return result;
      });
      try {
        const response = await remove(row.id);
        expect(response.status).toBe(status);
        const body = await response.json();
        expect(body.error).toBe(error);
        if (scenario === "unknown version") expect(body.message).toBe(earlyMessage);
        expect(removal).toHaveBeenCalledTimes(1);
        expect(memoryStore.get(row.id)).toEqual(replacement);
        expect(pointerStore.get(row.id)).toEqual(status === 500 ? undefined : pointer);
        expect(harnessState.deletionStore.size).toBe(scenario === "history cleanup" ? 1 : 0);
        expect(warnings).toHaveLength(0);
      } finally {
        removal.mockRestore();
      }
    });
  }
});

describe("flair#3508 — the pointer store holds a delete marker", () => {
  it("accepts an entry with a null value and stages no pointer write", async () => {
    const row = seedMemory("marker");
    harnessState.memoryVersions.set(row.id, 9);
    (pointers as any).primaryStore = { ...basePointerStore, getEntry: () => ({ version: 42, nodeId: 0, value: null }) };
    let attempt: any;
    onTransaction(txn => { attempt = txn; });
    expect(await remove(row.id)).toBe(true);
    expect(attempt.timestamp).toBe(9);
    expect(attempt.writes.map((write: any) => [write.store, write.key])).toEqual([
      [memory.primaryStore, row.id],
      [baseHistoryTable.primaryStore, expect.any(String)],
    ]);
    expect(memoryStore.has(row.id)).toBe(false);
    expect(harnessState.deletionStore.size).toBe(1);
  });

  it("preserves a version-10 replacement above Memory 9 despite a null marker at 42", async () => {
    const row = seedMemory("marker-replacement");
    harnessState.memoryVersions.set(row.id, 9);
    (pointers as any).primaryStore = { ...basePointerStore, getEntry: () => ({ version: 42, nodeId: 0, value: null }) };
    const replacement = { ...row, content: "replacement" };
    installHistoryTable();
    const stage = memory.delete;
    const removal = spyOn(memory, "delete").mockImplementation(async (id, ctx) => {
      memoryStore.set(id, replacement);
      harnessState.memoryVersions.set(id, 10);
      return stage(id, ctx);
    });
    try {
      const response = await remove(row.id);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe("delete_not_applied");
      expect(removal).toHaveBeenCalledTimes(1);
      expect(memoryStore.get(row.id)).toEqual(replacement);
      expect(harnessState.deletionStore.size).toBe(0);
    } finally {
      removal.mockRestore();
    }
  });

  it("refuses a live entry when the logical read found no pointer", async () => {
    const row = seedMemory("live-pointer");
    (pointers as any).primaryStore = { ...basePointerStore, getEntry: () => ({ version: 42, nodeId: 0, value: { memoryId: row.id } }) };
    const response = await remove(row.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "delete_not_applied", message: earlyMessage });
    expect(memoryStore.get(row.id)).toEqual(row);
    expect(harnessState.deletionStore.size).toBe(0);
  });

  it("refuses an entry whose value cannot be read", async () => {
    const row = seedMemory("unreadable-pointer");
    (pointers as any).primaryStore = { ...basePointerStore, getEntry: () => ({ version: 42, nodeId: 0 }) };
    const response = await remove(row.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "delete_not_applied", message: earlyMessage });
    expect(memoryStore.get(row.id)).toEqual(row);
    expect(harnessState.deletionStore.size).toBe(0);
  });
});

describe("flair#3508 — a row last written on another node", () => {
  function captureAttempt() {
    const box: { txn?: any } = {};
    onTransaction(txn => { box.txn = txn; });
    return box;
  }
  /** The next representable number above `n`, used when any maximum-version row has a nonzero or missing node ID. */
  function nextAbove(n: number): number {
    const next = new Float64Array([n]);
    new BigUint64Array(next.buffer)[0]++;
    return next[0];
  }

  it("pins one above a foreign row at the maximum", async () => {
    const row = seedMemory("foreign-max");
    harnessState.memoryVersions.set(row.id, 100);
    harnessState.memoryNodeIds.set(row.id, 7);
    const box = captureAttempt();
    expect(await remove(row.id)).toBe(true);
    expect(box.txn.timestamp).toBe(nextAbove(100));
    expect(memoryStore.has(row.id)).toBe(false);
    expect(harnessState.deletionStore.size).toBe(1);
  });

  it("pins the local maximum when a foreign row sits below it", async () => {
    const row = seedMemory("foreign-below");
    seedPointer(row);
    harnessState.memoryVersions.set(row.id, 100);
    harnessState.pointerVersions.set(row.id, 50);
    harnessState.pointerNodeIds.set(row.id, 7);
    const box = captureAttempt();
    expect(await remove(row.id)).toBe(true);
    expect(box.txn.timestamp).toBe(100);
  });

  it("pins one above a tie at the maximum that includes a foreign row", async () => {
    const row = seedMemory("foreign-tie");
    seedPointer(row);
    harnessState.memoryVersions.set(row.id, 100);
    harnessState.pointerVersions.set(row.id, 100);
    harnessState.pointerNodeIds.set(row.id, 7);
    const box = captureAttempt();
    expect(await remove(row.id)).toBe(true);
    expect(box.txn.timestamp).toBe(nextAbove(100));
  });

  it("treats a row with no nodeId as another node", async () => {
    const row = seedMemory("no-node-id");
    harnessState.memoryVersions.set(row.id, 100);
    const read = basePrimaryStore.getEntry;
    (memory as any).primaryStore = { ...basePrimaryStore, getEntry(id: string, options: any) {
      const entry = read(id, options);
      return entry && { value: entry.value, version: entry.version };
    } };
    const box = captureAttempt();
    expect(await remove(row.id)).toBe(true);
    expect(box.txn.timestamp).toBe(nextAbove(100));
  });

  it("refuses before staging when the pin passes the snapshot timestamp", async () => {
    const row = seedMemory("clock-ahead");
    harnessState.memoryVersions.set(row.id, 100);
    harnessState.memoryNodeIds.set(row.id, 7);
    harnessState.snapshotTimestamp = 100;
    const deletion = spyOn(memory, "delete");
    const history = spyOn(baseHistoryTable, "put");
    try {
      const response = await remove(row.id);
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.error).toBe("delete_not_applied");
      expect(body.message).toContain("clock");
      expect(deletion).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
      expect(harnessState.deletionStore.size).toBe(0);
      expect(memoryStore.get(row.id)).toEqual(row);
    } finally {
      deletion.mockRestore();
      history.mockRestore();
    }
  });

  async function refusedForeignAtMaximum(change: (snapshot: any) => void) {
    onTransaction(txn => change(txn.getReadTxn()));
    harnessState.memoryVersions.set("unusable", 5);
    harnessState.memoryNodeIds.set("unusable", 7);
    await refusedBeforeStaging();
  }

  for (const [name, change] of [
    ["missing", (snapshot: any) => { delete snapshot.getTimestamp; }],
    ["not a function", (snapshot: any) => { snapshot.getTimestamp = 5; }],
    ["throwing", (snapshot: any) => { snapshot.getTimestamp = () => { throw new Error("unavailable"); }; }],
    ["NaN", (snapshot: any) => { snapshot.getTimestamp = () => NaN; }],
    ["Infinity", (snapshot: any) => { snapshot.getTimestamp = () => Infinity; }],
  ] as const) {
    it(`refuses before staging when the snapshot timestamp is ${name}`, async () => {
      await refusedForeignAtMaximum(change);
    });
  }

  it("refuses before staging when the next number above the maximum is out of range", async () => {
    harnessState.memoryVersions.set("unusable", 8.64e15 - 1);
    harnessState.memoryNodeIds.set("unusable", 7);
    await refusedBeforeStaging();
  });

  it("pins at a timestamp exactly equal to the snapshot timestamp and deletes", async () => {
    const row = seedMemory("foreign-equal");
    harnessState.memoryVersions.set(row.id, 100);
    harnessState.memoryNodeIds.set(row.id, 7);
    harnessState.snapshotTimestamp = nextAbove(100);
    const box = captureAttempt();
    expect(await remove(row.id)).toBe(true);
    expect(box.txn.timestamp).toBe(nextAbove(100));
    expect(memoryStore.has(row.id)).toBe(false);
    expect(harnessState.deletionStore.size).toBe(1);
  });

  for (const [name, change] of [
    ["version", () => harnessState.memoryVersions.set("changed", 6)],
    ["node id", () => harnessState.memoryNodeIds.set("changed", 7)],
  ] as const) {
    it(`refuses when the row's ${name} changes between attempts`, async () => {
      const row = seedMemory("changed");
      const pointer = seedPointer(row);
      harnessState.memoryVersions.set(row.id, 5);
      const removals = installHistoryTable();
      const read = basePrimaryStore.getEntry;
      let reads = 0;
      (memory as any).primaryStore = { ...basePrimaryStore, getEntry(id: string, options: any) {
        if (options?.transaction) {
          reads++;
          if (reads === 2) {
            change();
            memoryStore.set(id, { ...row, content: "replacement" });
            options.transaction.memoryVersions.set(id, harnessState.memoryVersions.get(id));
            options.transaction.memoryNodeIds.set(id, harnessState.memoryNodeIds.get(id) ?? 0);
          }
        }
        return read(id, options);
      } };
      const stage = memory.delete;
      let calls = 0;
      const deletion = spyOn(memory, "delete").mockImplementation(async (id, ctx) => {
        calls++;
        const result = await stage(id, ctx);
        ctx.transaction.staged.pop();
        return result;
      });
      try {
        const response = await remove(row.id);
        expect(response.status).toBe(409);
        expect((await response.json()).error).toBe("delete_not_applied");
        expect(calls).toBe(1);
        expect(removals()).toBe(1);
        expect(memoryStore.get(row.id)?.content).toBe("replacement");
        expect(pointerStore.get(row.id)).toEqual(pointer);
        expect(harnessState.deletionStore.size).toBe(0);
      } finally {
        deletion.mockRestore();
      }
    });
  }
});
