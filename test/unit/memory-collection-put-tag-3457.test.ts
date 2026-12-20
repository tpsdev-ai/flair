// flair#3457 — a Memory lookup with `{ async: true }` and no method, for a PUT
// request (what Harper's collection PUT loop makes for each element), is tagged
// and throws its refusal. Any other lookup returns what main returns, untagged,
// so a refusal is returned rather than thrown.
import { beforeEach, describe, expect, it } from "bun:test";
import { harnessState, installMemoryHarperMock, resetHarnessState } from "../helpers/memory-search-harness";

const { Memory } = await installMemoryHarperMock();

const outcome = (promise: Promise<unknown>): Promise<{ ok: boolean; value: unknown }> =>
  promise.then((value) => ({ ok: true, value }), (value) => ({ ok: false, value }));

beforeEach(() => {
  resetHarnessState();
  harnessState.memoryStore.set("mem-el", { id: "mem-el", agentId: "agent-a", content: "original" });
});

describe("flair#3457 — the methodless async lookup for a PUT is tagged", () => {
  it("a lookup with a method, without async, or for a non-PUT request is not tagged", async () => {
    // A GET lookup with a method.
    const ws = (Memory as any).getResource({}, { method: "GET" }, { async: true, method: "get" });
    expect(ws instanceof Promise).toBe(false);
    // A methodless async lookup for a GET request.
    const bare = (Memory as any).getResource({}, { method: "GET" }, { async: true });
    expect(bare instanceof Promise).toBe(false);
    const settled = await outcome(bare.put({}));
    expect(settled.ok).toBe(true);
    expect(settled.value).toBeInstanceOf(Response);
    // A lookup with only a transaction context, as Harper's replication writer makes (simulated here).
    const internal = (Memory as any).getResource({}, { transaction: {} }, { async: true });
    expect(internal instanceof Promise).toBe(false);
    expect((await outcome(internal.put({}))).ok).toBe(true);
  });

  it("an addressed lookup with a method, without async, or for a non-PUT request is not tagged", async () => {
    // The Memory store has no per-id lock, so an addressed write is refused:
    // an untagged resource returns that refusal, a tagged one would throw it.
    const base: any = Object.getPrototypeOf(Memory);
    const lock = base.primaryStore;
    base.primaryStore = undefined;
    try {
      const options = [
        { async: true, method: "put" },
        { method: "put", isCollection: false },
        {},
        { hasContent: true, type: "update", method: "put" },
        { async: true, method: "get" },
      ];
      for (const option of options) {
        const resource = (Memory as any).getResource({ id: "mem-el" }, { method: "PUT" }, option);
        expect(resource instanceof Promise).toBe(false);
        const settled = await outcome(resource.put({}));
        expect(settled.ok).toBe(true);
        const response = settled.value as Response;
        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: "memory_lock_unavailable",
          message: "this instance's Memory store has no per-id write lock, so the write was refused; nothing was written",
        });
      }
    } finally {
      base.primaryStore = lock;
    }
  });

  it("a methodless async lookup for a PUT is tagged and throws its refusal", async () => {
    const element = await (Memory as any).getResource({}, { method: "PUT" }, { async: true });
    const settled = await outcome(element.put({}));
    expect(settled.ok).toBe(false);
    expect(settled.value).toBeInstanceOf(Response);
    expect((settled.value as Response).status).toBe(400);
  });

  it("a tagged element throws the refusal its write returns and resolves a success", async () => {
    for (const status of [400, 404, 409, 503]) {
      const element = await (Memory as any).getResource({ id: "mem-el" }, { method: "PUT" }, { async: true });
      const refusal = new Response(JSON.stringify({ error: `status_${status}` }), { status });
      element.putLocked = async () => refusal;
      const settled = await outcome(element.put({}));
      expect(settled.ok).toBe(false);
      expect(settled.value).toBe(refusal);
    }
    const element = await (Memory as any).getResource({ id: "mem-el" }, { method: "PUT" }, { async: true });
    const success = new Response("ok", { status: 200 });
    element.putLocked = async () => success;
    const settled = await outcome(element.put({}));
    expect(settled.ok).toBe(true);
    expect(settled.value).toBe(success);
  });
});
