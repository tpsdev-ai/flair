/**
 * owner-scoped-write-policy.test.ts — the owner-scoped write guard
 * (resources/owner-scoped-write-policy.ts): a non-admin agent's addressed
 * writes and collection PUT/PATCH/DELETE; collection POST is left to each
 * resource.
 *
 * Real-Harper coverage: owner-scoped-writes.test.ts checks the REST matrix;
 * owner-guard-2468-real-harper-load.test.ts injects stored-row read failures.
 */
import { describe, it, expect } from "bun:test";
import {
  addressesNoSingleRecord,
  bodyIdRefusal,
  guardOwnerScopedWrites,
  isAddressedKey,
  isRequestEntryTarget,
  OWNER_SCOPED_WRITE_GUARD,
  ownerScopedWriteGuardGaps,
  type OwnerScopedWriteDeps,
  type WriteCaller,
} from "../../resources/owner-scoped-write-policy";

/** A stand-in for a Harper table class: static getResource records each call and returns a marker. It declares one field, a text. */
function makeTable() {
  const calls: Array<{ target: unknown; context: unknown; options: unknown }> = [];
  class Table {
    static attributes = [{ name: "note", type: "String" }];
    static getResource(target: unknown, context: unknown, options: unknown) {
      calls.push({ target, context, options });
      return { resource: true, target };
    }
    validate(record: { note?: unknown }) { if (typeof record.note !== "string") throw new Error("not a text"); }
  }
  return { Table, calls };
}

const AGENT = { verdict: { kind: "agent", agentId: "caller", isAdmin: false } as WriteCaller };
const ADMIN = { verdict: { kind: "agent", agentId: "root", isAdmin: true } as WriteCaller };
const ANON = { verdict: { kind: "anonymous" } as WriteCaller };
const INTERNAL = { verdict: { kind: "internal" } as WriteCaller };

function deps(stored: Record<string, Record<string, unknown> | null> = {}, extra: Partial<OwnerScopedWriteDeps> = {}): OwnerScopedWriteDeps & { reads: unknown[] } {
  const reads: unknown[] = [];
  return {
    reads,
    resolveAuth: async (ctx: any) => ctx?.verdict ?? { kind: "internal" },
    readStored: async (_table: string, id: unknown) => { reads.push(id); return stored[String(id)] ?? null; },
    unreadable: () => new Response(JSON.stringify({ error: "owner_check_unavailable" }), { status: 503 }),
    readBody: (ctx: any) => ctx?.data,
    ...extra,
  };
}

/** A target carrying a permission marker. */
const entry = (id: unknown, isCollection = false) => ({ id, isCollection, checkPermission: {} });
/** An entry context carrying a verdict and (optionally) a parsed request body. */
const ctxWith = (verdict: { verdict: WriteCaller }, data?: unknown) => ({ ...verdict, data });

async function outcome(p: unknown): Promise<{ ok: unknown } | { refused: any }> {
  try { return { ok: await p }; } catch (err) { return { refused: err }; }
}

async function refusalBody(p: unknown): Promise<{ status: number; body: any }> {
  const o = await outcome(p);
  if (!("refused" in o)) throw new Error("expected a refusal");
  const r = o.refused;
  if (r instanceof Response) return { status: r.status, body: await r.json() };
  return { status: r.statusCode, body: { error: r.message } };
}

describe("guardOwnerScopedWrites", () => {
  for (const method of ["put", "patch", "delete"]) {
    it(`refuses a non-admin ${method} addressed to the collection with the named 403, before the table loads anything`, async () => {
      const { Table, calls } = makeTable();
      const d = deps();
      guardOwnerScopedWrites({ Relationship: Table }, { Relationship: "agentId" }, d);
      const r = await refusalBody((Table as any).getResource(entry(null, true), AGENT, { method }));
      expect(r).toEqual({ status: 403, body: { error: "forbidden: a non-admin write to Relationship must address one record by its id" } });
      expect(calls).toEqual([]);
      expect(d.reads).toEqual([]);
    });
  }

  it("treats a target with no id as addressing the collection", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps());
    const r = await refusalBody((Table as any).getResource(entry(null, false), AGENT, { method: "put" }));
    expect(r.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("treats a collection target that carries an id prefix as addressing the collection", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps());
    const r = await refusalBody((Table as any).getResource(entry("mine/", true), AGENT, { method: "put" }));
    expect(r.body.error).toBe("forbidden: a non-admin write to Memory must address one record by its id");
    expect(calls).toEqual([]);
  });

  it("delegates a non-admin collection POST to the resource", async () => {
    const { Table, calls } = makeTable();
    const d = deps();
    guardOwnerScopedWrites({ Presence: Table }, { Presence: "agentId" }, d);
    const target = entry(null, true);
    const o = await outcome((Table as any).getResource(target, AGENT, { method: "post" }));
    expect(o).toEqual({ ok: { resource: true, target } });
    expect(calls.length).toBe(1);
    expect(d.reads).toEqual([]);
  });

  for (const method of ["put", "patch", "delete", "post"]) {
    it(`refuses a non-admin ${method} of a record owned by another principal with the named 403`, async () => {
      const { Table, calls } = makeTable();
      const d = deps({ r1: { id: "r1", agentId: "owner", object: "secret-value" } });
      guardOwnerScopedWrites({ Relationship: Table }, { Relationship: "agentId" }, d);
      const r = await refusalBody((Table as any).getResource(entry("r1"), AGENT, { method }));
      expect(r).toEqual({ status: 403, body: { error: "forbidden: cannot modify Relationship owned by another principal" } });
      expect(JSON.stringify(r.body)).not.toContain("secret-value");
      expect(calls).toEqual([]);
      expect(d.reads).toEqual(["r1"]);
    });
  }

  it("decides on the record the target resolves to, using the table's owner field", async () => {
    const { Table, calls } = makeTable();
    const d = deps({ g1: { id: "g1", ownerId: "owner", granteeId: "caller" } });
    guardOwnerScopedWrites({ MemoryGrant: Table }, { MemoryGrant: "ownerId" }, d);
    const r = await refusalBody((Table as any).getResource(entry("g1"), AGENT, { method: "patch" }));
    expect(r.body.error).toBe("forbidden: cannot modify MemoryGrant owned by another principal");
    expect(calls).toEqual([]);
  });

  it("refuses a non-admin write to a stored record that carries no owner value", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps({ m1: { id: "m1", content: "x" } }));
    expect((await refusalBody((Table as any).getResource(entry("m1"), AGENT, { method: "patch" }))).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("lets a non-admin write its own record, and create one that does not exist yet", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps({ mine: { id: "mine", agentId: "caller" } }));
    expect("ok" in await outcome((Table as any).getResource(entry("mine"), AGENT, { method: "put" }))).toBe(true);
    expect("ok" in await outcome((Table as any).getResource(entry("new-id"), AGENT, { method: "put" }))).toBe(true);
    expect(calls.length).toBe(2);
  });

  for (const [label, ctx] of [["an admin agent", ADMIN], ["a trusted internal call", INTERNAL], ["an anonymous caller (refused by the resource's own gate)", ANON]] as const) {
    it(`leaves ${label} to the resource unchanged, on the collection and on another principal's record`, async () => {
      const { Table, calls } = makeTable();
      const d = deps({ r1: { id: "r1", agentId: "owner" } });
      guardOwnerScopedWrites({ Relationship: Table }, { Relationship: "agentId" }, d);
      expect("ok" in await outcome((Table as any).getResource(entry(null, true), ctx, { method: "put" }))).toBe(true);
      expect("ok" in await outcome((Table as any).getResource(entry("r1"), ctx, { method: "delete" }))).toBe(true);
      expect(calls.length).toBe(2);
      expect(d.reads).toEqual([]);
    });
  }

  it("delegates writes without a permission marker and reads synchronously", () => {
    const { Table, calls } = makeTable();
    const d = deps({ r1: { id: "r1", agentId: "owner" } });
    guardOwnerScopedWrites({ Relationship: Table }, { Relationship: "agentId" }, d);
    const plain = { id: "r1" };
    const authorized = { id: "r1", checkPermission: false };
    const outcomes = [
      (Table as any).getResource(plain, AGENT, { method: "put" }),
      (Table as any).getResource(authorized, AGENT, { method: "patch" }),
      (Table as any).getResource("r1", AGENT, { method: "delete" }),
      (Table as any).getResource(entry("r1"), AGENT, { method: "get" }),
      (Table as any).getResource(entry(null, true), AGENT, { method: "search" }),
      (Table as any).getResource(entry("r1"), AGENT, undefined),
    ];
    for (const o of outcomes) {
      expect(typeof (o as any)?.then).toBe("undefined");
      expect((o as any)?.resource).toBe(true);
    }
    expect(calls.length).toBe(outcomes.length);
    expect(d.reads).toEqual([]);
  });

  it("refuses with the unreadable refusal when the stored record cannot be read", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps({}, { readStored: async () => { throw new Error("disk"); } }));
    const r = await refusalBody((Table as any).getResource(entry("m1"), AGENT, { method: "patch" }));
    expect(r).toEqual({ status: 503, body: { error: "owner_check_unavailable" } });
    expect(calls).toEqual([]);
  });

  it("refuses with a named error when the caller cannot be resolved", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps({}, { resolveAuth: async () => { throw new Error("lookup"); } }));
    const r = await refusalBody((Table as any).getResource(entry("m1"), AGENT, { method: "put" }));
    expect(r).toEqual({ status: 500, body: { error: "the caller of this Memory write could not be verified, so it was refused; retry" } });
    expect(calls).toEqual([]);
  });

  it("is inherited by a resource class that extends the table", async () => {
    const { Table, calls } = makeTable();
    guardOwnerScopedWrites({ Relationship: Table }, { Relationship: "agentId" }, deps({ r1: { id: "r1", agentId: "owner" } }));
    class RelationshipResource extends (Table as any) {}
    const r = await refusalBody((RelationshipResource as any).getResource(entry("r1"), AGENT, { method: "patch" }));
    expect(r.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("passes `this` through to the inherited getResource", async () => {
    let seenThis: unknown = null;
    class Table { static getResource(this: unknown) { seenThis = this; return {}; } validate() {} }
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, deps({ mine: { id: "mine", agentId: "caller" } }));
    class MemoryResource extends Table {}
    await (MemoryResource as any).getResource(entry("mine"), AGENT, { method: "patch" });
    expect(seenThis).toBe(MemoryResource);
  });

  it("guards only tables named in the owner-field map, and is idempotent", () => {
    const owned = makeTable().Table;
    const unowned = makeTable().Table;
    const original = (unowned as any).getResource;
    const d = deps();
    expect(guardOwnerScopedWrites({ Memory: owned, Peer: unowned }, { Memory: "agentId" }, d)).toEqual(["Memory"]);
    const installed = (owned as any).getResource;
    expect(guardOwnerScopedWrites({ Memory: owned, Peer: unowned }, { Memory: "agentId" }, d)).toEqual(["Memory"]);
    expect((owned as any).getResource).toBe(installed);
    expect(Object.prototype.hasOwnProperty.call(owned, OWNER_SCOPED_WRITE_GUARD)).toBe(true);
    expect((unowned as any).getResource).toBe(original);
  });
});

describe("the field types of an admitted write", () => {
  const REFUSED = { status: 400, body: { error: "note must be a string" } };
  const guarded = (extra: Partial<OwnerScopedWriteDeps> = {}) => {
    const { Table, calls } = makeTable();
    const d = deps({ mine: { id: "mine", agentId: "caller" }, theirs: { id: "theirs", agentId: "owner" } }, extra);
    guardOwnerScopedWrites({ Memory: Table }, { Memory: "agentId" }, d);
    return { getResource: (...args: unknown[]) => (Table as any).getResource(...args), calls, reads: d.reads };
  };

  for (const method of ["post", "put", "patch"]) {
    it(`${method}: a wrong type is refused for an agent and an administrator, and the table is never reached`, async () => {
      const { getResource, calls } = guarded();
      for (const caller of [AGENT, ADMIN]) {
        expect(await refusalBody(getResource(entry("mine"), ctxWith(caller, { note: 7 }), { method }))).toEqual(REFUSED);
        expect(await refusalBody(getResource(entry("mine"), ctxWith(caller, Promise.resolve({ note: 7 })), { method }))).toEqual(REFUSED);
      }
      expect(await refusalBody(getResource(entry(null, true), ctxWith(ADMIN, [{ note: "a" }, { note: 7 }]), { method }))).toEqual(REFUSED);
      expect(calls).toEqual([]);
      expect("ok" in await outcome(getResource(entry("mine"), ctxWith(AGENT, { note: "a" }), { method }))).toBe(true);
    });
  }

  it("a body that is neither a plain object nor a list of them is refused for an agent and an administrator; the owner refusal comes first", async () => {
    const { getResource, calls } = guarded();
    for (const method of ["post", "put", "patch"]) {
      for (const body of [new Map([["note", "a"]]), null, "text", [{ note: 7 }, new Map()]]) {
        for (const caller of [AGENT, ADMIN]) {
          const refusal = await refusalBody(getResource(entry("mine"), ctxWith(caller, body), { method }));
          expect(refusal).toMatchObject({ status: 400, body: { error: "body_must_be_object" } });
          expect(refusal.body.message.includes("array")).toBe(method === "put");
        }
        expect((await refusalBody(getResource(entry("theirs"), ctxWith(AGENT, body), { method }))).status).toBe(403);
      }
    }
    expect(calls).toEqual([]);
  });

  it("a body decoded as undefined, null, empty text or no bytes is refused, except for a heartbeat; a call with its data in an argument is not checked", async () => {
    const { Table: Presence, calls } = makeTable();
    const { Table: Memory, calls: memoryCalls } = makeTable();
    guardOwnerScopedWrites({ Presence, Memory }, { Presence: "agentId", Memory: "agentId" }, deps());
    const call = (Table: unknown, method: string, context: object) => (Table as any).getResource(entry("mine"), context, { method });
    // `undefined` is a request without a body, and the promise of it a body that decodes to it.
    for (const body of [undefined, Promise.resolve(undefined), null, "", Buffer.alloc(0)]) {
      for (const caller of [AGENT, ADMIN]) {
        for (const [Table, method] of [[Memory, "post"], [Memory, "put"], [Memory, "patch"], [Presence, "put"], [Presence, "patch"]] as const) {
          expect((await refusalBody(call(Table, method, { ...ctxWith(caller, body), method: method.toUpperCase() }))).body.error).toBe("body_must_be_object");
        }
        expect("ok" in await outcome(call(Presence, "post", { ...ctxWith(caller, body), method: "POST" }))).toBe(true);
      }
    }
    for (const body of ["text", Buffer.from("a"), 0, false]) expect((await refusalBody(call(Presence, "post", { ...ctxWith(AGENT, body), method: "POST" }))).status).toBe(400);
    expect([calls.length, memoryCalls.length]).toEqual([10, 0]);
    // No `method` and no `data`: the context of a retained MQTT publish.
    for (const method of ["post", "put", "patch"]) expect("ok" in await outcome(call(Memory, method, ADMIN))).toBe(true);
    expect(memoryCalls.length).toBe(3);
  });

  it("a POST to the collection is checked", async () => {
    const { getResource, calls } = guarded();
    expect(await refusalBody(getResource(entry(null, true), ctxWith(AGENT, { note: 7 }), { method: "post" }))).toEqual(REFUSED);
    expect(calls).toEqual([]);
  });

  /** What Harper 5.4 hands over for a multipart/form-data body. */
  const parts = () => ({ async *[Symbol.asyncIterator]() { throw new Error("a part was read"); } });
  for (const method of ["post", "put", "patch"]) {
    it(`${method}: a body in parts is refused for an agent and an administrator, and neither a stored row nor the table is reached`, async () => {
      const { getResource, calls, reads } = guarded();
      for (const [target, caller, data] of [
        [entry("mine"), AGENT, parts()], [entry("theirs"), AGENT, Promise.resolve(parts())], [entry("mine"), ADMIN, parts()],
        [entry(null, true), ADMIN, parts()], ...(method === "post" ? [[entry(null, true), AGENT, parts()] as const] : []),
      ] as const) {
        const { status, body } = await refusalBody(getResource(target, ctxWith(caller, data), { method }));
        expect([status, body.error]).toEqual([400, "write_body_unreadable"]);
      }
      expect(reads).toEqual([]);
      expect(calls).toEqual([]);
      for (const caller of [ANON, INTERNAL]) expect("ok" in await outcome(getResource(entry("mine"), ctxWith(caller, parts()), { method }))).toBe(true);
    });
  }

  it("the owner refusal comes first, and the body id's", async () => {
    const { getResource } = guarded();
    expect((await refusalBody(getResource(entry("theirs"), ctxWith(AGENT, { note: 7 }), { method: "put" }))).status).toBe(403);
    expect((await refusalBody(getResource(entry("mine"), ctxWith(AGENT, { id: "theirs", note: 7 }), { method: "put" }))).status).toBe(403);
    expect((await refusalBody(getResource(entry(null, true), ctxWith(AGENT, [{ note: 7 }]), { method: "put" }))).status).toBe(403);
  });

  it("an anonymous caller, an internal call and a DELETE are not checked", async () => {
    const { getResource, calls } = guarded();
    for (const caller of [ANON, INTERNAL]) expect("ok" in await outcome(getResource(entry("mine"), ctxWith(caller, { note: 7 }), { method: "put" }))).toBe(true);
    expect("ok" in await outcome(getResource(entry("mine"), ctxWith(AGENT, { note: 7 }), { method: "delete" }))).toBe(true);
    expect(calls.length).toBe(3);
  });
});

describe("ownerScopedWriteGuardGaps", () => {
  it("is empty when every owner-scoped table in the registry is guarded", () => {
    const { Table } = makeTable();
    const tables = { Memory: Table };
    expect(ownerScopedWriteGuardGaps(tables, { Memory: "agentId" }, guardOwnerScopedWrites(tables, { Memory: "agentId" }, deps()))).toEqual([]);
  });

  it("names an owner-scoped table that has no table class in the registry", () => {
    expect(ownerScopedWriteGuardGaps({ Memory: makeTable().Table }, { Memory: "agentId", Soul: "agentId" }, ["Memory"]))
      .toEqual(["Soul is not a table class with a getResource() to guard"]);
  });

  it("reports a missing or empty registry", () => {
    expect(ownerScopedWriteGuardGaps(undefined, { Memory: "agentId" }, [])).toEqual(["the flair table registry is missing or empty"]);
    expect(ownerScopedWriteGuardGaps({}, { Memory: "agentId" }, [])).toEqual(["the flair table registry is missing or empty"]);
  });
});

describe("target predicates", () => {
  it("recognizes a non-null, non-false permission marker", () => {
    expect(isRequestEntryTarget({ checkPermission: {} })).toBe(true);
    expect(isRequestEntryTarget({ checkPermission: { super_user: false } })).toBe(true);
    expect(isRequestEntryTarget({ checkPermission: false })).toBe(false);
    expect(isRequestEntryTarget({})).toBe(false);
    expect(isRequestEntryTarget("r1")).toBe(false);
    expect(isRequestEntryTarget(null)).toBe(false);
  });

  it("recognizes a target that addresses no single record", () => {
    expect(addressesNoSingleRecord({ id: null })).toBe(true);
    expect(addressesNoSingleRecord({ id: undefined })).toBe(true);
    expect(addressesNoSingleRecord({ id: "x/", isCollection: true })).toBe(true);
    expect(addressesNoSingleRecord({ id: "r1", isCollection: false })).toBe(false);
    expect(addressesNoSingleRecord({ id: "r1" })).toBe(false);
  });

  it("matches a body id to the addressed key by text for a string or number pair, and element by element for arrays", () => {
    expect(isAddressedKey("r1", "r1")).toBe(true);
    expect(isAddressedKey(7, "7")).toBe(true);
    expect(isAddressedKey("r1", "r2")).toBe(false);
    expect(isAddressedKey(["a", "b"], ["a", "b"])).toBe(true);
    expect(isAddressedKey(["a", "b"], ["a", "c"])).toBe(false);
    expect(isAddressedKey(["a", "b"], ["a"])).toBe(false);
    expect(isAddressedKey(["7"], [7])).toBe(false);
    expect(isAddressedKey("r1", ["r1"])).toBe(false);
    expect(isAddressedKey("a,b", ["a", "b"])).toBe(false);
    expect(isAddressedKey(["a", "b"], "a,b")).toBe(false);
    expect(isAddressedKey("r1", { label: "r1" })).toBe(false);
    expect(isAddressedKey("true", true)).toBe(false);
  });

  it("names the refusal for a body id that is not the addressed record", async () => {
    const named = async (r: Response | null) => (r ? { status: r.status, body: await r.json() } : null);
    const NOT_ADDRESSED = { status: 403, body: { error: "write_id_not_addressed", message: "a write may name only the record it addresses" } };
    const MISMATCH = { status: 400, body: { error: "id_target_mismatch", message: "the request body id does not match the address it was sent to" } };
    expect(await named(bodyIdRefusal("fresh", { id: "victim", v: 1 }))).toEqual(NOT_ADDRESSED);
    expect(await named(bodyIdRefusal("r1", { id: ["r1"] }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal("r1", { id: ["victim", "x"] }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal("r1", { id: { label: "x" } }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal("r1", { id: true }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal("r1", { id: [] }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal(["a", "b"], { id: "a,b" }))).toEqual(MISMATCH);
    expect(await named(bodyIdRefusal("r1", [{ id: "r1" }, { id: "victim" }]))).toEqual(NOT_ADDRESSED); // array body element
    expect(await named(bodyIdRefusal("r1", [{ id: ["victim"] }]))).toEqual(MISMATCH);
    expect(bodyIdRefusal("r1", { id: "r1" })).toBeNull();
    expect(bodyIdRefusal(7, { id: "7" })).toBeNull();          // equal by text
    expect(bodyIdRefusal("r1", { v: 1 })).toBeNull();          // no body id
    expect(bodyIdRefusal("r1", { id: null })).toBeNull();
    expect(bodyIdRefusal(["a", "b"], { id: ["a", "b"] })).toBeNull();
    expect(bodyIdRefusal("r1", [{ id: "r1" }, { v: 1 }, "x", null])).toBeNull(); // non-object elements are left to the resource
    expect(bodyIdRefusal("r1", "victim")).toBeNull();          // a body that is not an object or array
    expect(bodyIdRefusal(null, { id: "victim" })).toBeNull();  // no addressed id
  });
});

describe("a write may name only the record it addresses (through the guard)", () => {
  for (const method of ["put", "patch", "post"]) {
    it(`refuses a non-admin ${method} whose string or number body id names a different record, with the named 403, before any stored read or write`, async () => {
      const { Table, calls } = makeTable();
      const d = deps();
      guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
      const r = await refusalBody((Table as any).getResource(entry("fresh-id"), ctxWith(AGENT, { id: "victim-id", summary: "x" }), { method }));
      expect(r).toEqual({ status: 403, body: { error: "write_id_not_addressed", message: "a write may name only the record it addresses" } });
      expect(JSON.stringify(r.body)).not.toContain("victim-id");
      expect(JSON.stringify(r.body)).not.toContain("fresh-id");
      expect(calls, "the table was never reached").toEqual([]);
      expect(d.reads, "no stored read happened before the body-id refusal").toEqual([]);
    });
  }

  for (const method of ["put", "patch", "post"]) {
    for (const [label, body] of [
      ["a composite body id", { id: ["victim-id", "x"], summary: "x" }],
      ["a one-element array body id", { id: ["victim-id"], summary: "x" }],
      ["an object body id", { id: { label: "victim-id" }, summary: "x" }],
      ["an array body whose element names another record", [{ id: "victim-id", summary: "x" }]],
    ] as const) {
      it(`refuses a non-admin ${method} with ${label}, before any stored read or write`, async () => {
        const { Table, calls } = makeTable();
        const d = deps();
        guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
        const r = await refusalBody((Table as any).getResource(entry("fresh-id"), ctxWith(AGENT, body), { method }));
        expect(r.status).toBe(Array.isArray(body) ? 403 : 400);
        expect(r.body.error).toBe(Array.isArray(body) ? "write_id_not_addressed" : "id_target_mismatch");
        expect(JSON.stringify(r.body)).not.toContain("victim-id");
        expect(JSON.stringify(r.body)).not.toContain("fresh-id");
        expect(calls, "the table was never reached").toEqual([]);
        expect(d.reads, "no stored read happened before the body-id refusal").toEqual([]);
      });
    }
  }

  it("admits an array body id equal to an array address", async () => {
    const { Table, calls } = makeTable();
    const d = deps();
    guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
    expect("ok" in await outcome((Table as any).getResource(entry(["a", "b"]), ctxWith(AGENT, { id: ["a", "b"], summary: "x" }), { method: "put" }))).toBe(true);
    expect(calls.length).toBe(1);
  });

  it("does not apply the body-id rule to DELETE", async () => {
    const { Table, calls } = makeTable();
    const d = deps({ "fresh-id": { id: "fresh-id", authorId: "caller" } });
    guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
    const o = await outcome((Table as any).getResource(entry("fresh-id"), ctxWith(AGENT, { id: "victim-id" }), { method: "delete" }));
    expect("ok" in o).toBe(true);
    expect(calls.length).toBe(1);
  });

  it("admits a caller-owned record with a matching or absent body id", async () => {
    const { Table, calls } = makeTable();
    const d = deps({ r1: { id: "r1", authorId: "caller" } });
    guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
    expect("ok" in await outcome((Table as any).getResource(entry("r1"), ctxWith(AGENT, { id: "r1", summary: "x" }), { method: "put" }))).toBe(true);
    expect("ok" in await outcome((Table as any).getResource(entry("r1"), ctxWith(AGENT, { summary: "x" }), { method: "patch" }))).toBe(true);
    expect(calls.length).toBe(2);
  });

  it("does not apply the body-id rule to a POST to a collection", async () => {
    const { Table, calls } = makeTable();
    const d = deps();
    guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
    const target = entry(null, true);
    const o = await outcome((Table as any).getResource(target, ctxWith(AGENT, { id: "anything" }), { method: "post" }));
    expect(o).toEqual({ ok: { resource: true, target } });
    expect(calls.length).toBe(1);
  });

  it("leaves an admin and an internal caller's differing body id unchanged", async () => {
    const { Table, calls } = makeTable();
    const d = deps({ "fresh-id": { id: "fresh-id", authorId: "owner" } });
    guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
    expect("ok" in await outcome((Table as any).getResource(entry("fresh-id"), ctxWith(ADMIN, { id: "victim-id" }), { method: "put" }))).toBe(true);
    expect("ok" in await outcome((Table as any).getResource(entry("fresh-id"), ctxWith(INTERNAL, { id: "victim-id" }), { method: "put" }))).toBe(true);
    expect("ok" in await outcome((Table as any).getResource(entry("fresh-id"), ctxWith(ADMIN, { id: ["victim-id", "x"] }), { method: "put" }))).toBe(true);
    expect("ok" in await outcome((Table as any).getResource(entry("fresh-id"), ctxWith(INTERNAL, { id: ["victim-id", "x"] }), { method: "put" }))).toBe(true);
    expect(calls.length).toBe(4);
  });

  for (const method of ["post", "put", "patch"]) {
    it(`refuses a non-admin addressed ${method} whose body cannot be read, and never calls the write`, async () => {
      const { Table, calls } = makeTable();
      const d = deps({ r1: { id: "r1", authorId: "caller" } }, { readBody: async () => { throw new Error("unparsable"); } });
      guardOwnerScopedWrites({ OrgEvent: Table }, { OrgEvent: "authorId" }, d);
      const r = await refusalBody((Table as any).getResource(entry("r1"), ctxWith(AGENT, undefined), { method }));
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("write_body_unreadable");
      expect(calls).toEqual([]);
    });
  }
});
