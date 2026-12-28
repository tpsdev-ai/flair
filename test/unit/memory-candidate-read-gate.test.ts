/**
 * memory-candidate-read-gate.test.ts — regression guard for flair#849.
 *
 * MemoryCandidate shipped with a `@table` schema declaration but NO
 * `@export` and no resource file at all, so `flair rem candidates` /
 * `flair rem promote` / `flair rem reject` (src/cli.ts) 404'd on every call
 * — a clean-room dogfood blocker. This file exercises the fix:
 * resources/MemoryCandidate.ts's allowRead()/get()/search()/post()/put()/
 * delete(), same "owner-only" composition Relationship.ts uses (parameterized
 * from RECORD_TYPES.MemoryCandidate — see record-types.ts's doc comment for
 * why "owner-only", not "open-within-org": a candidate is an unreviewed
 * draft distillation and must not be org-readable before promotion).
 *
 * Same mocking technique as relationship-read-gate.test.ts /
 * memory-grant-read-gate.test.ts: mock harper so the resource
 * class loads outside a real Harper runtime, then exercise allowRead()/
 * get()/search()/post()/put()/delete() directly against an in-memory store.
 * No other test/unit/ file imports resources/MemoryCandidate.ts, so this
 * file owns that mock+import with no collision risk.
 */
import { describe, it, expect, beforeEach, mock } from "bun:test";
import { rowStore, stageWrite, stagingTransaction } from "../helpers/staged-write-double";

let candidateStore: Map<string, any>;
let rowVersions: Map<string, number>;
/** The contexts that the resource's own writes were given. */
let writeContexts: any[];
/** The fields that each update named. */
let updates: any[];

function matchesCondition(record: any, cond: any): boolean {
  if (cond.operator && Array.isArray(cond.conditions)) {
    const results = cond.conditions.map((c: any) => matchesCondition(record, c));
    return cond.operator === "or" ? results.some(Boolean) : results.every(Boolean);
  }
  const fieldVal = record[cond.attribute];
  if (cond.comparator === "equals") return fieldVal === cond.value;
  if (cond.comparator === "not_equal") return fieldVal !== cond.value;
  return true;
}

class BaseMemoryCandidate {
  /** The id of the URL. */
  urlId: string | null = "cand_1";
  getId() { return this.urlId; }
  async get(target: any = this.urlId) {
    const id = typeof target === "string" ? target : target?.id;
    return candidateStore.get(id) ?? null;
  }
  async post(content: any) {
    const id = content.id ?? `cand_${Math.random().toString(36).slice(2)}`;
    candidateStore.set(id, { ...content, id });
    return id;
  }
  async delete(id: any) {
    candidateStore.delete(id);
    return true;
  }
  // Harper's table is static-callable (`databases.flair.MemoryCandidate.get/delete`),
  // which is how the owner-delete confirmation reaches it (flair#2355).
  static get(target?: any) { return new BaseMemoryCandidate().get(target); }
  static primaryStore = rowStore(() => candidateStore, rowVersions = new Map());
  static async put(row: any, ctx: any) {
    writeContexts.push(ctx);
    stageWrite(ctx, BaseMemoryCandidate.primaryStore, row.id, () => candidateStore.set(row.id, { ...row }));
  }
  static async update(id: string, fields: any, ctx: any) {
    writeContexts.push(ctx);
    updates.push(fields);
    stageWrite(ctx, BaseMemoryCandidate.primaryStore, id, () => candidateStore.set(id, { ...candidateStore.get(id), ...fields }));
  }
  static async delete(id: any, ctx: any) {
    stageWrite(ctx, BaseMemoryCandidate.primaryStore, id, () => candidateStore.delete(id));
    return true;
  }
  search(query?: any) {
    const conditions = Array.isArray(query) ? query : Array.isArray(query?.conditions) ? query.conditions : [];
    let records = Array.from(candidateStore.values());
    for (const cond of conditions) records = records.filter((r) => matchesCondition(r, cond));
    async function* gen() {
      for (const r of records) yield r;
    }
    return gen();
  }
}

const databasesMock = {
  flair: {
    MemoryCandidate: BaseMemoryCandidate,
    Agent: { get: async () => null, search: async () => [] },
  },
};

mock.module("harper", () => ({ server: { http: () => {}, getUser: async () => null }, databases: databasesMock, Resource: class {} }));

// Harper assigns `transaction` onto the global at load; the owner-delete
// confirmation (resources/owner-delete-recheck.ts) creates one when the caller
// has none, and keeps its read time as the transaction's start time.
(globalThis as any).transaction = stagingTransaction();

const { MemoryCandidate } = await import("../../resources/MemoryCandidate.ts");

function makeCandidate(ctxRequest: any, urlId: string | null = "cand_1") {
  const r: any = new (MemoryCandidate as any)();
  r.urlId = urlId;
  r.getContext = () => ({ request: ctxRequest });
  return r;
}
const agentCtx = (agentId: string, isAdmin = false) => ({ tpsAgent: agentId, tpsAgentIsAdmin: isAdmin });
const anonCtx = () => ({ tpsAnonymous: true });

const candidateRow = (overrides: Partial<Record<string, any>> = {}) => ({
  id: "cand_1",
  agentId: "agent-owner",
  claim: "secret-lesson-learned",
  status: "pending",
  generatedBy: "test-model",
  generatedAt: "2026-07-01T00:00:00.000Z",
  ...overrides,
});

/** The answer of a PUT or PATCH; its refusals are thrown or returned. */
const answerOf = (write: Promise<any>): Promise<any> => write.catch((err) => { if (err instanceof Response) return err; throw err; });

beforeEach(() => {
  candidateStore = new Map();
  rowVersions.clear();
  writeContexts = [];
  updates = [];
});

// ─── allowRead() ────────────────────────────────────────────────────────────

describe("MemoryCandidate.allowRead — identity gate (flair#849)", () => {
  it("anonymous is denied", async () => {
    const r = makeCandidate(anonCtx());
    expect(await (r as any).allowRead()).toBe(false);
  });

  it("a verified non-admin agent is allowed (per-record scoping is in get()/search())", async () => {
    const r = makeCandidate(agentCtx("agent-1"));
    expect(await (r as any).allowRead()).toBe(true);
  });

  it("an admin agent is allowed", async () => {
    const r = makeCandidate(agentCtx("agent-admin", true));
    expect(await (r as any).allowRead()).toBe(true);
  });

  it("an internal call (no request context) is allowed", async () => {
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    expect(await r.allowRead()).toBe(true);
  });
});

// ─── get() — by-id owner scoping ────────────────────────────────────────────

describe("MemoryCandidate.get() — anonymous denied, owner-scoped for non-admin, unfiltered for internal/admin", () => {
  it("anonymous get(<id>) → 404, never leaks candidate content", async () => {
    candidateStore.set("cand_1", candidateRow());
    const r = makeCandidate(anonCtx());
    const res = await (r as any).get("cand_1");
    expect(res instanceof Response).toBe(true);
    expect((res as Response).status).toBe(404);
    const body = await (res as Response).json();
    expect(JSON.stringify(body)).not.toContain("secret-lesson-learned");
  });

  it("verified non-admin get() of ANOTHER agent's candidate → 404 (not 403 — no existence confirmation)", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-attacker"));
    const res = await (r as any).get("cand_1");
    expect(res instanceof Response).toBe(true);
    expect((res as Response).status).toBe(404);
  });

  it("verified non-admin get() of ITS OWN candidate → returns the real record", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-owner"));
    const res = await (r as any).get("cand_1");
    expect(res instanceof Response).toBe(false);
    expect((res as any).claim).toBe("secret-lesson-learned");
  });

  it("a non-existent id for a non-admin agent → 404 (same as denied — no oracle for existence)", async () => {
    const r = makeCandidate(agentCtx("agent-owner"));
    const res = await (r as any).get("does-not-exist");
    expect(res instanceof Response).toBe(true);
    expect((res as Response).status).toBe(404);
  });

  it("internal call (no request context) → returns any id unchanged (FLAIR-NIGHTLY-REM staging path)", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    const res = await r.get("cand_1");
    expect(res instanceof Response).toBe(false);
    expect((res as any).claim).toBe("secret-lesson-learned");
  });

  it("admin agent → returns any id unchanged, no ownership check", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-admin", true));
    const res = await (r as any).get("cand_1");
    expect(res instanceof Response).toBe(false);
    expect((res as any).claim).toBe("secret-lesson-learned");
  });
});

// ─── search() — collection owner scoping (the flair rem candidates path) ──

describe("MemoryCandidate.search() — anonymous denied, owner-scoped for non-admin, unfiltered for internal/admin", () => {
  it("anonymous search() → 401", async () => {
    const r = makeCandidate(anonCtx());
    const res = await (r as any).search({ conditions: [] });
    expect(res instanceof Response).toBe(true);
    expect((res as Response).status).toBe(401);
  });

  it("a non-admin agent sees ONLY its own candidates — enforced SERVER-side, independent of what the client query asks for (mutation-sensitive: a client-side-only agentId filter, like the CLI's own, would pass this even if server scoping were removed)", async () => {
    candidateStore.set("cand_mine", candidateRow({ id: "cand_mine", agentId: "agent-1", status: "pending" }));
    candidateStore.set("cand_theirs", candidateRow({ id: "cand_theirs", agentId: "agent-2", status: "pending" }));
    const r = makeCandidate(agentCtx("agent-1"));
    // Deliberately NO agentId condition in the client query — only `status`.
    // If server-side owner scoping were missing/broken, this returns BOTH
    // rows; the assertion below only holds because search() itself injects
    // the owner condition.
    const res: any = await r.search({
      conditions: [{ attribute: "status", comparator: "equals", value: "pending" }],
      operator: "and",
    });
    const results: any[] = [];
    for await (const rec of res) results.push(rec);
    expect(results.map((rec) => rec.id)).toEqual(["cand_mine"]);
  });

  it("a non-admin agent sees ONLY its own candidates when the query mirrors the CLI's exact POST /MemoryCandidate/search_by_conditions shape (agentId + status conditions, client-side self-scoped)", async () => {
    candidateStore.set("cand_mine", candidateRow({ id: "cand_mine", agentId: "agent-1", status: "pending" }));
    candidateStore.set("cand_theirs", candidateRow({ id: "cand_theirs", agentId: "agent-2", status: "pending" }));
    const r = makeCandidate(agentCtx("agent-1"));
    // Mirrors src/cli.ts's exact query shape after Harper's search_by_conditions
    // wire translation: {conditions:[{attribute,comparator,value}, ...], operator}.
    const res: any = await r.search({
      conditions: [
        { attribute: "agentId", comparator: "equals", value: "agent-1" },
        { attribute: "status", comparator: "equals", value: "pending" },
      ],
      operator: "and",
    });
    const results: any[] = [];
    for await (const rec of res) results.push(rec);
    expect(results.map((rec) => rec.id)).toEqual(["cand_mine"]);
  });

  it("a non-admin agent's search() cannot use a wildcard condition + operator:'or' to broaden visibility past its own rows (boolean-injection guard)", async () => {
    candidateStore.set("cand_mine", candidateRow({ id: "cand_mine", agentId: "agent-1" }));
    candidateStore.set("cand_theirs", candidateRow({ id: "cand_theirs", agentId: "agent-2" }));
    const r = makeCandidate(agentCtx("agent-1"));
    // A malicious caller supplies a condition that matches EVERY row (no
    // record's agentId equals this sentinel) combined with operator:"or",
    // hoping the "or" escapes to the top level and unions in every agent's
    // rows. The owner condition is always the outermost AND (Relationship.ts's
    // same discipline) — the attacker's wildcard+"or" stays trapped inside a
    // nested group that itself must still satisfy the AND, so it can only
    // ever narrow the caller's OWN rows, never broaden past them.
    const res: any = await r.search({
      conditions: [{ attribute: "agentId", comparator: "not_equal", value: "no-such-agent-sentinel" }],
      operator: "or",
    });
    const results: any[] = [];
    for await (const rec of res) results.push(rec);
    expect(results.map((rec) => rec.id)).toEqual(["cand_mine"]);
  });

  it("an admin agent sees every candidate, unfiltered", async () => {
    candidateStore.set("cand_mine", candidateRow({ id: "cand_mine", agentId: "agent-1" }));
    candidateStore.set("cand_theirs", candidateRow({ id: "cand_theirs", agentId: "agent-2" }));
    const r = makeCandidate(agentCtx("agent-admin", true));
    const res: any = await r.search({ conditions: [] });
    const results: any[] = [];
    for await (const rec of res) results.push(rec);
    expect(results.map((rec) => rec.id).sort()).toEqual(["cand_mine", "cand_theirs"]);
  });

  it("an internal call (no request context) is unfiltered — the FLAIR-NIGHTLY-REM dedup-scan path (MemoryReflect.ts)", async () => {
    candidateStore.set("cand_mine", candidateRow({ id: "cand_mine", agentId: "agent-1" }));
    candidateStore.set("cand_theirs", candidateRow({ id: "cand_theirs", agentId: "agent-2" }));
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    const res: any = await r.search({});
    const results: any[] = [];
    for await (const rec of res) results.push(rec);
    expect(results.map((rec) => rec.id).sort()).toEqual(["cand_mine", "cand_theirs"]);
  });
});

// ─── MUTATION-CHECK NOTE ────────────────────────────────────────────────────
// The two "sees ONLY its own candidates" / boolean-injection tests above were
// manually mutation-tested during development: temporarily short-circuiting
// search() to `return super.search(query);` right after the `denied` check
// (treating every `scoped` outcome as `unfiltered`, the same bypass a
// regression could introduce) made BOTH tests FAIL (each observed
// `cand_theirs` in the result), confirming neither is vacuously true.
// Reverted before commit — see flair#849's fix report for the before/after
// test output.

// ─── post() — no-forge attribution (owner self-attribution only) ──────────

/** A candidate as Harper accepts it from a POST. */
const newCandidate = (agentId: string) => ({ agentId, claim: "x", status: "pending", generatedAt: "2026-07-01T00:00:00.000Z" });

describe("MemoryCandidate.post() — anonymous denied, non-admin can only self-attribute", () => {
  it("anonymous is denied with 401, nothing written", async () => {
    const r = makeCandidate(anonCtx(), null);
    const res: any = await r.post({ id: "cand-anon", agentId: "agent-1", claim: "x" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(401);
    expect(candidateStore.has("cand-anon")).toBe(false);
  });

  it("a non-admin agent may create a candidate attributed to itself", async () => {
    const r = makeCandidate(agentCtx("agent-1"), null);
    const id = await r.post(newCandidate("agent-1"));
    expect([...candidateStore.values()]).toEqual([{ ...newCandidate("agent-1"), id }]);
  });

  it("a non-admin agent CANNOT create a candidate claiming another agent's id — 403, nothing written", async () => {
    const r = makeCandidate(agentCtx("agent-attacker"), null);
    const res: any = await r.post({ id: "cand-forged", agentId: "agent-victim", claim: "x" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(403);
    expect(candidateStore.has("cand-forged")).toBe(false);
  });

  it("an admin agent may create on behalf of another agentId — unfiltered", async () => {
    const r = makeCandidate(agentCtx("agent-admin", true), null);
    const id = await r.post(newCandidate("agent-other"));
    expect([...candidateStore.values()]).toEqual([{ ...newCandidate("agent-other"), id }]);
  });

  it("an internal call passes agentId through unchanged — the FLAIR-NIGHTLY-REM staging writer's shape", async () => {
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    r.urlId = null;
    const id = await r.post(newCandidate("agent-internal"));
    expect([...candidateStore.values()]).toEqual([{ ...newCandidate("agent-internal"), id }]);
  });

  it("a POST by an agent with an id or a decision is a 400, and nothing is stored; a null id, target or reviewerId is accepted (flair#3666)", async () => {
    const decisions = { status: "rejected", target: "memory", reviewerId: "pending", reviewRationale: "it holds", decidedAt: "2026-07-03T00:00:00.000Z" };
    for (const ctx of [agentCtx("agent-1"), agentCtx("agent-admin", true)]) {
      const post = (fields: any) => makeCandidate(ctx, null).post({ ...newCandidate("agent-1"), ...fields });
      const inPath = () => makeCandidate(ctx, "cand-chosen/").post(newCandidate("agent-1"));
      for (const refused of [inPath, ...["cand-chosen", "", ["a", "b"]].map((id) => () => post({ id }))]) {
        const res: any = await refused();
        expect([res.status, await res.json()]).toEqual([400, { error: "id of a new candidate is chosen by the server: leave it out", code: "candidate_id_not_accepted" }]);
      }
      for (const [field, value] of Object.entries(decisions)) {
        const res: any = await post({ [field]: value });
        expect([res.status, await res.json()]).toEqual([400, { error: `${field} is part of a decision: POST a pending candidate, then PATCH it`, code: "candidate_already_decided" }]);
      }
      expect(candidateStore.size).toBe(0);
      const id = await post({ id: null, target: null, reviewerId: null });
      expect([...candidateStore.values()]).toEqual([{ ...newCandidate("agent-1"), id, target: null, reviewerId: null }]);
      candidateStore.clear();
    }
  });
});

// ─── put() — no-forge attribution (the promote/reject write path) ─────────

describe("MemoryCandidate.put() — anonymous denied, non-admin cannot rewrite another agent's candidate", () => {
  it("anonymous is denied with 401, nothing written", async () => {
    const r = makeCandidate(anonCtx());
    const res: any = await r.put({ id: "cand-anon", agentId: "agent-1", status: "rejected" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(401);
    expect(candidateStore.has("cand-anon")).toBe(false);
  });

  it("a non-admin agent may update its own candidate (the promote/reject shipped shape: ...candidate, status, reviewerId, etc.)", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-1" }));
    const r = makeCandidate(agentCtx("agent-1"));
    const res: any = await r.put({ ...candidateRow({ agentId: "agent-1" }), status: "rejected", reviewerId: "agent-1", reviewRationale: "not useful" });
    expect(res instanceof Response).toBe(false);
    expect(candidateStore.get("cand_1").status).toBe("rejected");
  });

  it("a non-admin agent CANNOT update another agent's candidate — 403, unchanged in the store", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-attacker"));
    const res: any = await r.put({ ...candidateRow({ agentId: "agent-owner" }), status: "rejected", reviewerId: "agent-attacker" });
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(403);
    expect(candidateStore.get("cand_1").status).toBe("pending");
  });

  it("an admin agent may update any candidate — unfiltered", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-admin", true));
    const res: any = await r.put({ ...candidateRow({ agentId: "agent-owner" }), status: "promoted", target: "memory", reviewerId: "agent-admin" });
    expect(res instanceof Response).toBe(false);
    expect(candidateStore.get("cand_1").status).toBe("promoted");
  });

  it("an internal call passes through unfiltered", async () => {
    candidateStore.set("cand_1", candidateRow({ agentId: "agent-owner" }));
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    const res: any = await r.put({ ...candidateRow({ agentId: "agent-owner" }), status: "promoted" });
    expect(res instanceof Response).toBe(false);
    expect(candidateStore.get("cand_1").status).toBe("promoted");
  });
});

// ─── put() and patch() — a stored decision stands (flair#3597) ────────────

describe("MemoryCandidate PUT and PATCH store only over a pending candidate (flair#3597)", () => {
  const DECISION = { status: "rejected", reviewerId: "agent-owner", reviewRationale: "too narrow", decidedAt: "2026-07-03T00:00:00.000Z" };
  const REJECTED = { status: "rejected", reviewerId: "agent-a", decidedAt: "2026-07-02T00:00:00.000Z" };
  const callers: Record<string, any> = { "the owner": agentCtx("agent-owner"), "an administrator": agentCtx("agent-admin", true), "an internal call": undefined };
  /** The request as each verb sends it: PUT the whole row with `fields`, PATCH only `fields`. */
  const bodies: Record<string, (fields: any) => any> = { put: (fields) => ({ ...candidateRow(), ...fields }), patch: (fields) => ({ ...fields }) };
  const write = (caller: any, verb: string, body: any, id = "cand_1") => {
    const r = makeCandidate(caller);
    if (caller === undefined) r.getContext = () => undefined;
    r.urlId = id;
    return answerOf(r[verb](body));
  };
  /** `change` runs before each of the resource's own commits, `times` times. */
  async function changedBeforeCommit(change: () => void, times: number, run: () => Promise<any>): Promise<any> {
    const saved = (globalThis as any).transaction;
    let left = times;
    (globalThis as any).transaction = stagingTransaction({ beforeCommit: () => { if (left-- > 0) change(); } });
    try { return await run(); } finally { (globalThis as any).transaction = saved; }
  }

  /** The candidate `row` is stored after the checks on the instance, right before the write's own first read. */
  async function storedBeforeOwnRead(row: any, run: () => Promise<any>): Promise<any> {
    const saved = BaseMemoryCandidate.get;
    BaseMemoryCandidate.get = (target?: any) => { BaseMemoryCandidate.get = saved; candidateStore.set(row.id, row); return saved(target); };
    try { return await run(); } finally { BaseMemoryCandidate.get = saved; }
  }

  /** `change` runs once, after the resource's first commit and before it reads the row again. */
  async function changedAfterCommit(change: () => void, run: () => Promise<any>): Promise<any> {
    const saved = (globalThis as any).transaction;
    let left = 1;
    (globalThis as any).transaction = async (ctx: any, callback: () => any) => {
      const result = await saved(ctx, callback);
      if (left-- > 0) change();
      return result;
    };
    try { return await run(); } finally { (globalThis as any).transaction = saved; }
  }

  for (const [verb, body] of Object.entries(bodies)) {
    for (const [name, caller] of Object.entries(callers)) {
      it(`${verb} by ${name}: a decision over a pending candidate is stored; over a decided one it is a 409 that names the stored decision`, async () => {
        candidateStore.set("cand_1", candidateRow());
        expect(await write(caller, verb, body(DECISION))).toBeUndefined();
        expect(candidateStore.get("cand_1")).toEqual(candidateRow(DECISION));

        for (const fields of [DECISION, { status: "pending" }, { claim: "another text" }]) {
          candidateStore.set("cand_1", candidateRow(REJECTED));
          const res = await write(caller, verb, body(fields));
          expect(res.status).toBe(409);
          expect(await res.json()).toEqual({ error: "candidate is not pending: rejected by agent-a at 2026-07-02T00:00:00.000Z", code: "candidate_not_pending", id: "cand_1" });
          expect(candidateStore.get("cand_1")).toEqual(candidateRow(REJECTED));
        }
      });
    }

    it(`${verb} by an agent that does not own the candidate: the ownership answer, for a decided candidate too, and it names no decision`, async () => {
      for (const stored of [candidateRow(), candidateRow(REJECTED)]) {
        candidateStore.set("cand_1", stored);
        const { agentId: _agentId, ...withoutOwner } = body(DECISION);
        const res = await write(agentCtx("agent-other"), verb, withoutOwner);
        expect(res.status).toBe(403);
        expect(await res.text()).not.toMatch(/agent-a|rejected|pending/);
        expect(candidateStore.get("cand_1")).toEqual(stored);
      }
    });

    it(`${verb}: any status but pending is a 409`, async () => {
      candidateStore.set("cand_1", candidateRow({ status: "archived" }));
      const res = await write(callers["the owner"], verb, body(DECISION));
      expect([res.status, (await res.json()).error]).toEqual([409, "candidate is not pending: archived"]);
      expect(candidateStore.get("cand_1")).toEqual(candidateRow({ status: "archived" }));
    });

    it(`${verb}: the stored decision sent again is a 409, and nothing is written`, async () => {
      candidateStore.set("cand_1", candidateRow(DECISION));
      const res = await write(callers["the owner"], verb, body(DECISION));
      expect([res.status, (await res.json()).code]).toEqual([409, "candidate_not_pending"]);
      expect(candidateStore.get("cand_1")).toEqual(candidateRow(DECISION));
      expect(writeContexts).toEqual([]);
    });

    it(`${verb} by the owner with another owner in the body is a 403, and without a sign-in a 401; nothing is written`, async () => {
      candidateStore.set("cand_1", candidateRow());
      for (const agentId of ["agent-other", ""]) expect((await write(callers["the owner"], verb, body({ ...DECISION, agentId }))).status).toBe(403);
      expect((await write(anonCtx(), verb, body(DECISION))).status).toBe(401);
      expect(candidateStore.get("cand_1")).toEqual(candidateRow());
      expect(writeContexts).toEqual([]);
    });

    it(`${verb} by the owner of a candidate that is stored after the first check: a body that changes the owner is a 403 and nothing is written; one that names the same owner is stored`, async () => {
      for (const agentId of verb === "put" ? ["", null] : ["agent-other", "", null]) {
        candidateStore.clear();
        const res = await storedBeforeOwnRead(candidateRow(), () => write(callers["the owner"], verb, body({ ...DECISION, agentId })));
        expect([res?.status, await res?.json()]).toEqual([403, { error: "forbidden: the owner of a record cannot be changed" }]);
        expect(candidateStore.get("cand_1")).toEqual(candidateRow());
      }
      expect(writeContexts).toEqual([]);

      candidateStore.clear();
      expect(await storedBeforeOwnRead(candidateRow(), () => write(callers["the owner"], verb, body({ ...DECISION, agentId: "agent-owner" })))).toBeUndefined();
      expect(candidateStore.get("cand_1")).toEqual(candidateRow(DECISION));
    });

    it(`${verb}: when only the last look at the caller finds no sign-in, the answer is a 401 without the decision, and nothing is written`, async () => {
      for (const stored of [candidateRow(), candidateRow(REJECTED)]) {
        candidateStore.set("cand_1", stored);
        const r = makeCandidate(undefined);
        let signedIn = verb === "put" ? 2 : 1;
        r.getContext = () => ({ request: signedIn-- > 0 ? agentCtx("agent-owner") : anonCtx() });
        const res = await answerOf(r[verb](body(DECISION)));
        expect([signedIn, res.status, await res.json()]).toEqual([-1, 401, { error: "authentication required" }]);
        expect(candidateStore.get("cand_1")).toEqual(stored);
      }
      expect(writeContexts).toEqual([]);
    });

    it(`${verb} of a list to one candidate is a 400, and nothing is written`, async () => {
      candidateStore.set("cand_1", candidateRow());
      const res = await write(callers["the owner"], verb, [body(DECISION)]);
      expect([res.status, (await res.json()).error]).toEqual([400, "body_must_be_object"]);
      expect(candidateStore.get("cand_1")).toEqual(candidateRow());
      expect(writeContexts).toEqual([]);
    });

    it(`${verb}: a decision that is stored before the commit stands`, async () => {
      candidateStore.set("cand_1", candidateRow());
      const promoted = candidateRow({ status: "promoted", target: "memory", reviewerId: "agent-a", decidedAt: "2026-07-02T00:00:00.000Z" });
      const res = await changedBeforeCommit(() => candidateStore.set("cand_1", promoted), 1, () => write(callers["the owner"], verb, body(DECISION)));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("candidate is not pending: promoted to memory by agent-a at 2026-07-02T00:00:00.000Z");
      expect(candidateStore.get("cand_1")).toEqual(promoted);
    });

    it(`${verb}: a candidate that changes before each of the three commits is a 409 stored_row_changed`, async () => {
      candidateStore.set("cand_1", candidateRow());
      let n = 0;
      const res = await changedBeforeCommit(() => candidateStore.set("cand_1", candidateRow({ target: `target-${++n}` })), 9, () => write(callers["the owner"], verb, body(DECISION)));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("stored_row_changed");
      expect(n).toBe(3);
      expect(candidateStore.get("cand_1")).toEqual(candidateRow({ target: "target-3" }));
    });

    it(`${verb} does not recreate a candidate removed after staging and before commit`, async () => {
      candidateStore.set("cand_1", candidateRow());
      const res = await changedBeforeCommit(() => candidateStore.delete("cand_1"), 1, () => write(callers["the owner"], verb, body(DECISION)));
      // The checks run again and find no candidate.
      expect(res.status).toBe(404);
      expect(candidateStore.size).toBe(0);
    });

    for (const [name, change] of Object.entries({
      "the stored row does not show the write": () => candidateStore.set("cand_1", candidateRow()),
      "another write changes one of its fields": () => candidateStore.set("cand_1", { ...candidateStore.get("cand_1"), reviewRationale: "changed" }),
      "another write removes the row": () => candidateStore.delete("cand_1"),
      "the row cannot be read": () => { const get = candidateStore.get; candidateStore.get = () => { candidateStore.get = get; throw new Error("read failed"); }; },
    } as Record<string, () => void>)) {
      it(`${verb}: when ${name} right after the commit, the answer is a 503 write_outcome_unknown, and the write is not repeated`, async () => {
        candidateStore.set("cand_1", candidateRow());
        const res = await changedAfterCommit(change, () => write(callers["the owner"], verb, body(DECISION)));
        expect([res.status, (await res.json()).error]).toEqual([503, "write_outcome_unknown"]);
        expect(writeContexts).toHaveLength(1);
      });
    }

    it(`${verb}: the write runs as the request's user`, async () => {
      candidateStore.set("cand_1", candidateRow());
      const r = makeCandidate(agentCtx("agent-owner"));
      r.urlId = "cand_1";
      const context = { ...r.getContext(), user: { username: "user-a" } };
      r.getContext = () => context;
      await r[verb](body(DECISION));
      expect(writeContexts.map((ctx) => ctx.user)).toEqual([context.user]);
    });
  }

  it("a field that the body leaves out is removed by a put and kept by a patch", async () => {
    for (const [verb, body] of Object.entries(bodies)) {
      candidateStore.set("cand_1", candidateRow({ target: "memory" }));
      expect(await write(callers["the owner"], verb, body(DECISION))).toBeUndefined();
      expect(candidateStore.get("cand_1")).toEqual(candidateRow(verb === "put" ? DECISION : { ...DECISION, target: "memory" }));
    }
  });

  it("patch: a field that another write changes before the commit stays", async () => {
    candidateStore.set("cand_1", candidateRow());
    const res = await changedBeforeCommit(() => candidateStore.set("cand_1", candidateRow({ scopeTag: "tag-1" })), 1, () => write(callers["the owner"], "patch", { ...DECISION }));
    expect(res).toBeUndefined();
    expect(candidateStore.get("cand_1")).toEqual(candidateRow({ ...DECISION, scopeTag: "tag-1" }));
  });

  it("put: a text that changes before the commit is compared again: 409, and the changed row stays", async () => {
    candidateStore.set("cand_1", candidateRow());
    const changed = candidateRow({ scopeTag: "tag-1" });
    const res = await changedBeforeCommit(() => candidateStore.set("cand_1", changed), 1, () => write(callers["the owner"], "put", candidateRow(DECISION)));
    expect([res?.status, (await res?.json())?.code]).toEqual([409, "candidate_fixed"]);
    expect(candidateStore.get("cand_1")).toEqual(changed);
  });

  it("patch: a decision without a reviewer, or with `admin`, that runs again names the agent", async () => {
    for (const reviewerId of [undefined, "admin"]) {
      candidateStore.set("cand_1", candidateRow());
      expect(await changedBeforeCommit(() => candidateStore.set("cand_1", candidateRow({ target: "memory", reviewerId: "agent-a" })), 1, () => write(callers["the owner"], "patch", { ...DECISION, reviewerId }))).toBeUndefined();
      expect(candidateStore.get("cand_1")).toEqual(candidateRow({ ...DECISION, target: "memory" }));
    }
  });

  it("patch: an update names only the fields of the decision (flair#3666)", async () => {
    for (const caller of Object.values(callers)) {
      candidateStore.set("cand_1", candidateRow({ note: { a: [1] } }));
      updates = [];
      expect(await write(caller, "patch", { ...candidateStore.get("cand_1"), ...DECISION })).toBeUndefined();
      expect(updates).toEqual([DECISION]);
    }
  });

  it("patch of a candidate that is not stored: get()'s 404, and nothing is stored", async () => {
    for (const caller of Object.values(callers)) {
      const res = await write(caller, "patch", { ...DECISION }, "none");
      const absent: any = await makeCandidate(agentCtx("agent-owner")).get("none");
      expect([res.status, await res.text()]).toEqual([absent.status, await absent.text()]);
    }
    expect(candidateStore.size).toBe(0);
  });

  it("put of a candidate that is not stored is a 404 that names POST, and nothing is stored (flair#3666)", async () => {
    for (const caller of Object.values(callers)) {
      const res = await write(caller, "put", candidateRow());
      expect([res.status, await res.json()]).toEqual([404, { error: "no candidate has this id: POST a new one to /MemoryCandidate, and the server chooses its id", code: "candidate_not_stored", id: "cand_1" }]);
    }
    expect(candidateStore.size).toBe(0);
  });

  for (const [verb, body] of Object.entries(bodies)) {
    it(`${verb}: ${verb === "put" ? "another or a missing value" : "another value"} for an ordinary field outside the decision is a 409 that names the field, for each caller; a null for an absent field is no change (flair#3666)`, async () => {
      const full = candidateRow({ sourceMemoryIds: ["m1", "m2"], scopeTag: "tag-1", visibilityRuling: "shared", rationalePrompt: "a prompt", supersedes: null, note: { a: [1] } });
      for (const caller of Object.values(callers)) {
        for (const [field, value] of Object.entries({ claim: "another", sourceMemoryIds: ["m2", "m1"], scopeTag: null, visibilityRuling: undefined, generatedBy: "", generatedAt: "2026-07-01", supersedes: "cand_0", note: { a: [2] }, added: 0, toString: "text" })) {
          candidateStore.set("cand_1", full);
          const sent = body({ ...(verb === "put" ? full : {}), ...DECISION, [field]: value });
          if (verb === "put" && value === undefined) delete sent[field];
          const res = await write(caller, verb, sent);
          expect([res.status, await res.json()], field).toEqual([409, { error: `${field} of a stored candidate cannot change: reject the candidate and POST a new one`, code: "candidate_fixed", id: "cand_1" }]);
          expect(candidateStore.get("cand_1")).toEqual(full);
        }
        // The same values, a null or undefined for a field that the row lacks, and the reverse are no change, also for a name that an object literal inherits.
        const { supersedes: _, ...same } = structuredClone(full) as any;
        candidateStore.set("cand_1", { ...full, valueOf: null });
        expect(await write(caller, verb, { ...same, ...DECISION, added: null, later: undefined, toString: null })).toBeUndefined();
        expect(candidateStore.get("cand_1")).toMatchObject({ ...same, ...DECISION });
      }
    });

    it(`${verb}: the owner's decision names the owner, another reviewer is a 403, and \`admin\` counts as the owner; an administrator or an internal call can name another (flair#3666)`, async () => {
      const { reviewerId: _, ...unnamed } = DECISION;
      const [named, asAdmin] = ["agent-b", "admin"].map((reviewerId) => ({ ...unnamed, reviewerId }));
      for (const stored of [candidateRow(), candidateRow({ reviewerId: "agent-a" })]) {
        for (const fields of [named, { reviewerId: "agent-b" }, { reviewerId: "" }]) {
          candidateStore.set("cand_1", stored);
          const res = await write(callers["the owner"], verb, body(fields));
          expect([res.status, await res.json()]).toEqual([403, { error: "reviewerId names the agent that sends the decision: leave it out or send agent-owner", code: "reviewer_not_caller", id: "cand_1" }]);
          expect(candidateStore.get("cand_1")).toEqual(stored);
        }
        for (const fields of [unnamed, { ...unnamed, reviewerId: null }, { ...unnamed, reviewerId: "admin" }]) {
          candidateStore.set("cand_1", stored);
          expect(await write(callers["the owner"], verb, body(fields))).toBeUndefined();
          expect(candidateStore.get("cand_1")).toEqual(candidateRow(DECISION));
        }
        candidateStore.set("cand_1", stored);
        expect(await write(callers["the owner"], verb, body({ reviewRationale: "a note" }))).toBeUndefined();
        expect(candidateStore.get("cand_1")).toEqual({ ...(verb === "put" ? candidateRow() : stored), reviewRationale: "a note" });
        candidateStore.set("cand_1", stored);
        expect(await write(callers["the owner"], verb, body({ reviewerId: "admin" }))).toBeUndefined();
        expect(candidateStore.get("cand_1")).toEqual(candidateRow({ reviewerId: "agent-owner" }));
      }
      // An earlier refusal comes before the one of the reviewer.
      for (const [stored, fields, error] of [
        [candidateRow({ status: "rejected" }), named, "candidate is not pending: rejected"],
        [candidateRow(), { ...named, promotedRowId: "mem-1" }, "forbidden: promotedRowId is set by the promotion workflow"],
      ] as const) {
        candidateStore.set("cand_1", stored);
        expect((await (await write(callers["the owner"], verb, body(fields))).json()).error).toBe(error);
      }
      for (const name of ["an administrator", "an internal call"]) for (const fields of [named, asAdmin]) {
        candidateStore.set("cand_1", candidateRow());
        expect(await write(callers[name], verb, body(fields))).toBeUndefined();
        expect(candidateStore.get("cand_1")).toEqual(candidateRow(fields));
      }
    });
  }

  it("put of a row without an id stores it under the id of the URL", async () => {
    candidateStore.set("cand_2", candidateRow({ id: "cand_2" }));
    const { id: _id, ...withoutId } = candidateRow(DECISION);
    expect(await write(callers["the owner"], "put", withoutId, "cand_2")).toBeUndefined();
    expect([...candidateStore]).toEqual([["cand_2", candidateRow({ ...DECISION, id: "cand_2" })]]);
  });

  it("patch by an administrator changes the candidate of the URL, not one that the body names", async () => {
    candidateStore.set("cand_1", candidateRow());
    expect(await write(callers["an administrator"], "patch", { ...DECISION, id: "cand_2" })).toBeUndefined();
    expect([...candidateStore]).toEqual([["cand_1", candidateRow(DECISION)]]);
  });

  it("the server's record of a promoted row is kept, and a write that changes it is a 403", async () => {
    for (const [verb, body] of Object.entries(bodies)) for (const caller of [callers["the owner"], callers["an administrator"]]) {
      const stored = candidateRow({ promotedRowId: "mem-1", promotedRowInstanceToken: "token-1" });
      candidateStore.set("cand_1", stored);
      for (const changed of [{ promotedRowId: "mem-2" }, { promotedRowInstanceToken: "token-2" }]) {
        expect((await write(caller, verb, body(changed))).status).toBe(403);
        expect(candidateStore.get("cand_1")).toEqual(stored);
      }
      expect(await write(caller, verb, body(DECISION))).toBeUndefined();
      expect(candidateStore.get("cand_1")).toEqual({ ...stored, ...DECISION });
    }
  });

  it("the sentence leaves out a reviewer and a time that the row does not have", async () => {
    candidateStore.set("cand_1", candidateRow({ status: "rejected", target: "memory" }));
    expect((await (await write(callers["the owner"], "patch", { ...DECISION })).json()).error).toBe("candidate is not pending: rejected");
    candidateStore.set("cand_1", candidateRow({ status: "promoted" }));
    expect((await (await write(callers["the owner"], "patch", { ...DECISION })).json()).error).toBe("candidate is not pending: promoted");
  });
});

// ─── delete() — owner-only, mirrors MemoryGrant.ts's delete() ─────────────

describe("MemoryCandidate.delete() — anonymous denied, owner-scoped for non-admin, unfiltered for internal/admin", () => {
  it("anonymous is denied with 401", async () => {
    candidateStore.set("cand-del-1", candidateRow({ id: "cand-del-1", agentId: "owner" }));
    const r = makeCandidate(anonCtx());
    const res: any = await r.delete("cand-del-1");
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(401);
    expect(candidateStore.has("cand-del-1")).toBe(true);
  });

  it("a non-admin agent can delete its own candidate", async () => {
    candidateStore.set("cand-del-2", candidateRow({ id: "cand-del-2", agentId: "agent-1" }));
    const r = makeCandidate(agentCtx("agent-1"));
    await r.delete("cand-del-2");
    expect(candidateStore.has("cand-del-2")).toBe(false);
  });

  it("a non-admin agent CANNOT delete another agent's candidate — 403, untouched", async () => {
    candidateStore.set("cand-del-3", candidateRow({ id: "cand-del-3", agentId: "agent-owner" }));
    const r = makeCandidate(agentCtx("agent-attacker"));
    const res: any = await r.delete("cand-del-3");
    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(403);
    expect(candidateStore.has("cand-del-3")).toBe(true);
  });

  it("an internal call (no request context) is trusted and can delete", async () => {
    candidateStore.set("cand-del-4", candidateRow({ id: "cand-del-4", agentId: "owner" }));
    const r: any = new (MemoryCandidate as any)();
    r.getContext = () => undefined;
    await r.delete("cand-del-4");
    expect(candidateStore.has("cand-del-4")).toBe(false);
  });

  it("an admin agent is trusted and can delete", async () => {
    candidateStore.set("cand-del-5", candidateRow({ id: "cand-del-5", agentId: "owner" }));
    const r = makeCandidate(agentCtx("agent-admin", true));
    await r.delete("cand-del-5");
    expect(candidateStore.has("cand-del-5")).toBe(false);
  });

  it("deleting a non-existent id for a non-admin agent is a clean no-op (no FORBIDDEN oracle)", async () => {
    const r = makeCandidate(agentCtx("agent-1"));
    const res: any = await r.delete("does-not-exist");
    expect(res instanceof Response).toBe(false);
  });
});
