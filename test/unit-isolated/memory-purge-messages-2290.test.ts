import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { databasesMock, harnessState, installMemoryHarperMock, matchesCondition, resetHarnessState } from "../helpers/memory-search-harness";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
await installMemoryHarperMock();
const { MemoryPurge } = await import("../../resources/MemoryPurge.ts");
const historyTable = {
  put: databasesMock.flair.MemoryDeletionHistory.put,
  async get(id: string) { return harnessState.deletionStore.get(id) ?? null; },
  async delete(id: string, ctx: any) {
    ctx.transaction.staged.push(() => harnessState.deletionStore.delete(id));
  },
};
(databasesMock.flair as any).MemoryDeletionHistory = historyTable;

const spies: Array<{ mockRestore(): void }> = [];
let requestPointerSnapshot: Map<string, any> | null = null;
beforeEach(() => {
  resetHarnessState();
  requestPointerSnapshot = null;
  spies.push(spyOn(databasesMock.flair.MemoryHostSource, "delete").mockImplementation(async (id: any, context?: any) => {
    context.transaction.staged.push(() => harnessState.pointerStore.delete(typeof id === "string" ? id : id?.memoryId));
    return { ok: true };
  }));
  const search = databasesMock.flair.MemoryHostSource.search;
  spies.push(spyOn(databasesMock.flair.MemoryHostSource, "search").mockImplementation((query: any, context?: unknown) => {
    // When captured, the request snapshot serves contextless searches; explicit contexts read the committed store.
    if (context !== undefined || requestPointerSnapshot === null) return search(query);
    const snapshot = requestPointerSnapshot;
    return (async function* () {
      for (const row of snapshot.values()) {
        if (matchesCondition(row, { operator: query?.operator ?? "and", conditions: query?.conditions ?? [] })) yield row;
      }
    })();
  }));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function seed(id: string) {
  harnessState.memoryStore.set(id, { id, agentId: "owner", content: "original", createdAt: "2026-10-07T00:00:00.000Z", durability: "permanent" });
  harnessState.pointerStore.set(id, { memoryId: id, hostSource: '{"v":1,"host":"openclaw","kind":"run","id":"run-bbbbbbbb"}', authorId: "owner", receivedAt: "2026-10-07T00:00:00.000Z" });
}

async function purge(ids: string[]) {
  requestPointerSnapshot = new Map(harnessState.pointerStore);
  const resource: any = new MemoryPurge();
  const context = { transaction: { open: 1, saveCommits: false, staged: [] } };
  resource.getContext = () => context;
  const response = await resource.post({ ids });
  if (!(response instanceof Response)) return { status: 200, body: response };
  expect(response).toBeInstanceOf(Response);
  return { status: response.status, body: await response.json() };
}

function keepMemory(id: string) {
  const originalDelete = databasesMock.flair.Memory.delete;
  spies.push(spyOn(databasesMock.flair.Memory, "delete").mockImplementation(async (target, ctx) => {
    if (target === id) {
      // The staged delete is dropped at the commit.
      ctx.transaction.addWrite({ key: id, store: databasesMock.flair.Memory.primaryStore, commit() {} });
      return true;
    }
    return originalDelete(target, ctx);
  }));
}

test("healthy purge confirms cleanup of pointer-bearing rows", async () => {
  seed("removed-a");
  seed("removed-b");
  const { status, body } = await purge(["removed-a", "removed-b"]);
  expect(status).toBe(200);
  expect(body).toEqual({ removed: 2, removedIds: ["removed-a", "removed-b"] });
  expect(harnessState.memoryStore.size).toBe(0);
  expect(harnessState.pointerStore.size).toBe(0);
  expect([...harnessState.deletionStore.values()].map((row) => row.memoryId)).toEqual(["removed-a", "removed-b"]);
});

/** Another write commits a change of `id` with `version` once the purge staged
 *  its delete: at once, or when the purge's staged writes start to commit (this
 *  double commits them one by one, so the changed row is the first target). */
function changeOnceStaged(id: string, version: number, when: "at once" | "at the commit") {
  const change = () => {
    harnessState.memoryStore.set(id, { ...harnessState.memoryStore.get(id), summary: "changed" });
    harnessState.memoryVersions.set(id, version);
  };
  const originalDelete = databasesMock.flair.Memory.delete;
  spies.push(spyOn(databasesMock.flair.Memory, "delete").mockImplementation(async (target, ctx) => {
    const result = await originalDelete(target, ctx);
    if (target === id) {
      if (when === "at once") change();
      else ctx.transaction.staged.unshift(change);
    }
    return result;
  }));
}

for (const when of ["at once", "at the commit"] as const) {
  test(`a target changed ${when} by a write that started earlier returns the named 409 and deletes nothing`, async () => {
    seed("changed");
    seed("unchanged");
    changeOnceStaged("changed", harnessState.snapshotTimestamp - 1, when);
    const { status, body } = await purge(["changed", "unchanged"]);
    expect(status).toBe(409);
    expect(body).toEqual({
      error: "memory_purge_targets_changed",
      message: "the rows this purge targets changed while it held their locks; nothing was deleted; retry the purge",
      ids: ["changed", "unchanged"],
    });
    expect([...harnessState.memoryStore.keys()]).toEqual(["changed", "unchanged"]);
    expect(harnessState.memoryStore.get("changed").summary).toBe("changed");
    expect(harnessState.pointerStore.size).toBe(2);
    expect(harnessState.deletionStore.size).toBe(0);
  });

  test(`a target changed ${when} by a write that started later stays stored, and the others are removed`, async () => {
    seed("changed");
    seed("unchanged");
    changeOnceStaged("changed", harnessState.snapshotTimestamp + 1, when);
    const { status, body } = await purge(["changed", "unchanged"]);
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: "memory_purge_unconfirmed", ids: ["changed"], removedIds: ["unchanged"] });
    expect([...harnessState.memoryStore.keys()]).toEqual(["changed"]);
    expect([...harnessState.deletionStore.values()].map((row) => row.memoryId)).toEqual(["unchanged"]);
  });
}

test("history still stored returns the named 500 before the still-stored 409", async () => {
  seed("stored");
  keepMemory("stored");
  spies.push(spyOn(historyTable, "delete").mockResolvedValue(undefined));
  const { status, body } = await purge(["stored"]);
  expect(status).toBe(500);
  expect(body).toMatchObject({
    error: "memory_purge_history_cleanup_unconfirmed",
    message: "these rows are still stored after the commit; their deletion-history records were not deleted and are still stored",
    stillStoredIds: ["stored"], removedIds: [],
  });
  expect(body.historyIds).toEqual([...harnessState.deletionStore.keys()]);
  expect(harnessState.pointerStore.has("stored")).toBe(true);
});

test("failed history delete reports deletion not confirmed", async () => {
  seed("stored");
  keepMemory("stored");
  spies.push(spyOn(historyTable, "delete").mockRejectedValue(new Error("history delete failed")));
  const { status, body } = await purge(["stored"]);
  expect(status).toBe(500);
  expect(body.error).toBe("memory_purge_history_cleanup_unconfirmed");
  expect(body.message).toBe("these rows are still stored after the commit; could not confirm deletion of their deletion-history records (history delete failed)");
  expect(harnessState.deletionStore.size).toBe(1);
});

test("failed history confirmation read reports deletion not confirmed after deletion commits", async () => {
  seed("stored");
  keepMemory("stored");
  spies.push(spyOn(historyTable, "get").mockRejectedValue(new Error("history read failed")));
  const { status, body } = await purge(["stored"]);
  expect(status).toBe(500);
  expect(body.error).toBe("memory_purge_history_cleanup_unconfirmed");
  expect(body.message).toBe("these rows are still stored after the commit; could not confirm deletion of their deletion-history records (history read failed)");
  expect(body.historyIds).toHaveLength(1);
  expect(harnessState.deletionStore.size).toBe(0);
  expect(harnessState.memoryStore.has("stored")).toBe(true);
});

for (const failure of ["throw", "skip"] as const) {
  test(`mixed batch with ${failure} pointer cleanup names removedIds in the message`, async () => {
    seed("stored");
    seed("removed");
    keepMemory("stored");
    const pointerDelete = spyOn(databasesMock.flair.MemoryHostSource, "delete");
    spies.push(pointerDelete);
    if (failure === "throw") pointerDelete.mockRejectedValue(new Error("pointer delete failed"));
    else pointerDelete.mockResolvedValue({ ok: true });
    const { status, body } = await purge(["stored", "removed"]);
    expect(status).toBe(500);
    expect(body).toMatchObject({
      error: "memory_purge_pointer_cleanup_failed",
      stillStoredIds: ["stored"], removedIds: ["removed"],
      message: failure === "throw"
        ? "the pointer-row delete for rows in removedIds failed (pointer delete failed)"
        : "rows in removedIds still have a pointer row after its delete",
    });
    expect(body.ids).toEqual(["removed"]);
    expect(harnessState.memoryStore.has("stored")).toBe(true);
    expect(harnessState.memoryStore.has("removed")).toBe(false);
    expect(harnessState.pointerStore.has("stored")).toBe(true);
    expect(harnessState.pointerStore.has("removed")).toBe(true);
    expect([...harnessState.deletionStore.values()].map((row) => row.memoryId)).toEqual(["removed"]);
  });
}

for (const failure of ["search", "unavailable", "memory-read"] as const) {
  test(`pointer confirmation ${failure} returns the named 500`, async () => {
    seed("removed");
    if (failure === "search") {
      spies.push(spyOn(databasesMock.flair.MemoryHostSource, "search").mockImplementation(() => { throw new Error("pointer read failed"); }));
    } else if (failure === "unavailable") {
      spies.push(spyOn(databasesMock.flair.MemoryHostSource, "search").mockImplementation(() => { throw new Error("unused"); }));
      (databasesMock.flair.MemoryHostSource as any).search = undefined;
    } else {
      spies.push(spyOn(databasesMock.flair.MemoryHostSource, "delete").mockResolvedValue({ ok: true }));
      const originalGet = databasesMock.flair.Memory.get;
      let reads = 0;
      spies.push(spyOn(databasesMock.flair.Memory, "get").mockImplementation(async (...args) => {
        // Five reads precede it: the two target-set resolves and the re-reads of
        // the delete, its confirmation, and the pointer transaction.
        if (++reads === 6) throw new Error("memory confirmation read failed");
        return originalGet(...args);
      }));
    }
    const { status, body } = await purge(["removed"]);
    expect(status).toBe(500);
    expect(body).toMatchObject({
      error: "memory_purge_pointer_cleanup_failed", removedIds: ["removed"], stillStoredIds: [],
      message: `could not confirm pointer-row deletion for rows in removedIds (${failure === "search"
        ? "pointer read failed" : failure === "unavailable" ? "MemoryHostSource table unavailable" : "memory confirmation read failed"})`,
    });
    expect(harnessState.memoryStore.has("removed")).toBe(false);
    expect(harnessState.deletionStore.size).toBe(1);
  });
}

test("history cleanup failure takes precedence over pointer confirmation failure", async () => {
  seed("stored");
  seed("removed");
  keepMemory("stored");
  spies.push(spyOn(historyTable, "delete").mockResolvedValue(undefined));
  spies.push(spyOn(databasesMock.flair.MemoryHostSource, "search").mockImplementation(() => { throw new Error("pointer read failed"); }));
  const { status, body } = await purge(["stored", "removed"]);
  expect(status).toBe(500);
  expect(body).toMatchObject({
    error: "memory_purge_history_cleanup_unconfirmed", stillStoredIds: ["stored"], removedIds: ["removed"],
  });
});

test("pointer delete failure remains named when confirmation also fails", async () => {
  seed("removed");
  spies.push(spyOn(databasesMock.flair.MemoryHostSource, "delete").mockRejectedValue(new Error("pointer delete failed")));
  spies.push(spyOn(databasesMock.flair.MemoryHostSource, "search").mockImplementation(() => { throw new Error("pointer read failed"); }));
  const { status, body } = await purge(["removed"]);
  expect(status).toBe(500);
  expect(body).toMatchObject({
    error: "memory_purge_pointer_cleanup_failed", removedIds: ["removed"],
    message: "the pointer-row delete for rows in removedIds failed (pointer delete failed)",
  });
});

for (const thrown of [null, undefined]) {
  for (const stage of ["delete", "search"] as const) {
    test(`pointer ${stage} throwing ${String(thrown)} returns the named 500`, async () => {
      seed("removed");
      spies.push(spyOn(databasesMock.flair.MemoryHostSource, stage).mockImplementation(() => { throw thrown; }));
      const { status, body } = await purge(["removed"]);
      expect(status).toBe(500);
      expect(body.error).toBe("memory_purge_pointer_cleanup_failed");
      expect(body.message).toBe(stage === "delete"
        ? `the pointer-row delete for rows in removedIds failed (${String(thrown)})`
        : `could not confirm pointer-row deletion for rows in removedIds (${String(thrown)})`);
    });
  }
}
