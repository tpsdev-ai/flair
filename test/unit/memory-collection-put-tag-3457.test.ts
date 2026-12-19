// flair#3457 — only Harper's collection PUT loop tags the element resource.
// A subscription (WebSocket/MQTT) or any other lookup on `/Memory/<id>` must
// get exactly what main returns: the resource itself, untagged, so a refusal
// is returned rather than thrown.
import { beforeEach, describe, expect, it } from "bun:test";
import { harnessState, installMemoryHarperMock, resetHarnessState } from "../helpers/memory-search-harness";

const { Memory } = await installMemoryHarperMock();

const outcome = (promise: Promise<unknown>): Promise<{ ok: boolean; value: unknown }> =>
  promise.then((value) => ({ ok: true, value }), (value) => ({ ok: false, value }));

beforeEach(() => {
  resetHarnessState();
  harnessState.memoryStore.set("mem-el", { id: "mem-el", agentId: "agent-a", content: "original" });
});

describe("flair#3457 — only the collection PUT element lookup is tagged", () => {
  it("a subscription lookup on /Memory/<id> is not tagged", async () => {
    // The WebSocket path resolves the by-id resource with `{ async: true, method: "get" }`.
    const ws = (Memory as any).getResource({}, { method: "GET" }, { async: true, method: "get" });
    expect(ws instanceof Promise).toBe(false);
    // A protocol lookup that hands only `{ async: true }` (no method) is still
    // a GET, not the collection PUT: it stays untagged and returns refusals.
    const bare = (Memory as any).getResource({}, { method: "GET" }, { async: true });
    expect(bare instanceof Promise).toBe(false);
    const settled = await outcome(bare.put({}));
    expect(settled.ok).toBe(true);
    expect(settled.value).toBeInstanceOf(Response);
    // Harper's replication writer asks the table for a resource with
    // `{ async: true }` and a transaction context (no request method): also
    // untagged, exactly as on main.
    const internal = (Memory as any).getResource({}, { transaction: {} }, { async: true });
    expect(internal instanceof Promise).toBe(false);
    expect((await outcome(internal.put({}))).ok).toBe(true);
  });

  it("the collection PUT element lookup is tagged and throws its refusal", async () => {
    const element = await (Memory as any).getResource({}, { method: "PUT" }, { async: true });
    const settled = await outcome(element.put({}));
    expect(settled.ok).toBe(false);
    expect(settled.value).toBeInstanceOf(Response);
    expect((settled.value as Response).status).toBe(400);
  });
});
