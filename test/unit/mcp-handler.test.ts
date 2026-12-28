/**
 * mcp-handler.test.ts — the Model-2 custom /mcp handler + sub→Agent resolution.
 *
 * These are the auth-critical assertions the integration harness can't make at
 * the unit level:
 *
 *   - tools/list returns EXACTLY the curated TOOLS definitions the caller may
 *     list (no raw CRUD, no extras).
 *   - sub → Agent resolution: an existing Credential(kind:"idp", idpSubject=sub)
 *     maps to its principalId; an unknown sub with JIT OFF is DENIED (not run as
 *     anonymous/admin); an unknown sub with JIT ON provisions a NON-admin agent.
 *   - tools/call scopes to the RESOLVED agent: the delegated handler receives a
 *     context whose request.tpsAgent is the resolved principalId — never the
 *     tool arguments (no forging).
 *   - a tools/call whose token has no sub, or an unresolvable sub, is denied.
 *   - unknown tool / bad JSON-RPC → proper errors.
 *
 * We mock harper (databases: Credential/Agent) AND the 7 delegated
 * handler modules, so each tool's invocation is capturable and we can assert the
 * exact agent context + args it forwards.
 */

import { mock, describe, it, expect, beforeEach, afterEach, afterAll, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { installRowCreateTransaction, rowCreateTable } from "../helpers/row-create-double.ts";
import { conform } from "../helpers/mcp-conformance";

// ─── Capture state for the mocked handlers ───────────────────────────────────
let lastCall: { resource: string; ctx: any; args: any } | null = null;

/**
 * Base for every capture double, shaped like Harper's real `Resource` on the
 * two points that decide whether an in-process delegation works at all:
 *
 *   - `isCollection` is a GETTER WITH NO SETTER on the prototype, backed by a
 *     PRIVATE field. Assigning to it from outside throws under ESM's strict
 *     mode — exactly what the real class does. The doubles previously carried a
 *     public `isCollection = false` data field, which silently ACCEPTED the
 *     assignment mcp-tools.ts used to make and let the whole suite pass green
 *     while `memory_store`/`memory_update`/`workspace_set`/`orgevent` threw
 *     `TypeError: Cannot set property isCollection …` against a real Harper.
 *   - `static getResource(target, context, options)` is the only way to obtain
 *     a collection-bound instance, mirroring Harper's own signature — which is
 *     what resources/in-process.ts's collectionResource() calls.
 *
 * Keep both properties. A double that is easier to satisfy than the real class
 * cannot catch this class of bug.
 */
class HarperShapedBase {
  #collection = false;
  _ctx: any;
  constructor(_id: any, ctx: any) { this._ctx = ctx; }
  get isCollection() { return this.#collection; }
  static getResource(_target: any, ctx: any, options?: any) {
    const r = new (this as any)(undefined, ctx) as HarperShapedBase;
    if (options?.isCollection) r.#collection = true;
    return r;
  }
}

// Each mocked handler records the delegation context (getContext via ctor arg2)
// and the args it was called with, then returns a marker so we can assert the
// dispatch reached the right tool.
function makeHandlerMock(resource: string, method: string) {
  return class extends HarperShapedBase {
    async [method](args: any) {
      lastCall = { resource, ctx: this._ctx, args };
      return { ok: true, resource, agentId: this._ctx?.request?.tpsAgent };
    }
  };
}

// Memory has post/get/delete on the same class.
//
// flair#1181 — the by-id read/delete doubles are shaped like Harper's REAL
// static-vs-instance split, because the divergence between them IS the bug:
//   - STATIC `Cls.get(target, ctx)` / `Cls.delete(target, ctx)` is the
//     transactional wrapper the fixed tools call. It loads the row and hands
//     the override a RequestTarget (never a bare string), then returns the
//     loaded record. This is also the Ed25519 REST path.
//   - INSTANCE `.get(<string>)` on an UNLOADED record (tables leave
//     `loadAsInstance` at its `undefined` default) routes to `getProperty()` —
//     a field accessor — and returns `undefined`. That is the #1181 404: the
//     read never loads the row, so makeByIdReadGate's `!record` branch fires
//     on the caller's OWN record. The fixed tools no longer call the instance
//     form; this faithful shape makes any regression back to
//     `new Cls(undefined, ctx).get(id)` fail loudly (undefined → 404).
// A double whose instance-get returns canned data (as this one used to) is
// easier to satisfy than the real class and cannot catch this class of bug.
// flair#2537, flair#2541 — the server's response to a write whose body carries
// "REDACT-ME": `redactedValues` and `stored`, the post-redaction text that
// write committed (flair#2467). "WITHHELD" models a server that reports the
// count without `stored`. Any other body gets the response it always had.
// flair#2561: "SUMMARY-ONLY" models a `stored` that holds a summary and no
// content; "WITH-SUMMARY" a response that also carries the body's own
// `summary` beside a `stored` that holds only the content.
const REDACTED_ROW_ID = "mock-redacted-row";
function redactedWriteResponse(body: any): Record<string, unknown> {
  const content = typeof body?.content === "string" ? body.content : "";
  if (!content.includes("REDACT-ME")) return {};
  let stored: Record<string, string> | undefined = { content: content.replaceAll("REDACT-ME", "[redacted]") };
  for (const field of ["summary", "trigger"] as const) {
    const v = body?.[field];
    if (typeof v === "string" && v.includes("REDACT-ME")) stored[field] = v.replaceAll("REDACT-ME", "[redacted]");
  }
  if (content.includes("WITHHELD")) stored = undefined;
  else if (content.includes("SUMMARY-ONLY")) stored = { summary: "a stored summary" };
  return {
    // Always this id: Memory.get throws on it, so an echo that read the row after
    // the write would fail (flair#2537).
    id: REDACTED_ROW_ID,
    written: true,
    redactedValues: 1,
    ...(content.includes("WITH-SUMMARY") ? { summary: "a summary REDACT-ME" } : {}),
    ...(stored ? { stored } : {}),
  };
}

// A row whose stored content still carries the credential-shaped text: the
// shape a pre-flair#2407 row has, which a basement/restore re-put redacts.
const LEGACY_ROW_ID = "mock-legacy-row";
// flair#3524 — a skill, whose update is a PUT, and two rows whose write is refused with a 409: one that changed, one for another reason.
const SKILL_ROW_ID = "mock-skill-row";
const CHANGED_ROW_ID = "mock-changed-row";
const REFUSED_ROW_ID = "mock-refused-row";
// Two rows whose PATCH throws: one was deleted after the read, one fails.
const DELETED_ROW_ID = "mock-deleted-row";
const FAILING_ROW_ID = "mock-failing-row";
const conflict = (error: string) => new Response(JSON.stringify({ error, message: "the row's own message" }), { status: 409 });

class MemoryMock extends HarperShapedBase {
  async post(args: any) {
    lastCall = { resource: "Memory.post", ctx: this._ctx, args, isCollection: this.isCollection } as any;
    return { ok: true, resource: "Memory.post", agentId: this._ctx?.request?.tpsAgent, ...redactedWriteResponse(args) };
  }
  // flair#1181 — the default memory_update writes via the STATIC transactional
  // path (the instance put on an unloaded `new Cls(undefined, ctx)` throws
  // "Invalid primary key type: undefined"). The instance put below is left for
  // faithfulness but is no longer reached. flair#3524 — an ordinary memory goes
  // through patch, which answers with a body only after a redaction, a skill
  // through put.
  static async patch(id: any, data: any, ctx: any) {
    lastCall = { resource: "Memory.patch", ctx, args: { id, data } };
    if (id === CHANGED_ROW_ID) return conflict("stored_row_changed");
    if (id === REFUSED_ROW_ID) return conflict("another_reason");
    if (id === DELETED_ROW_ID) throw Object.assign(new Error("not found: the table's own text"), { statusCode: 404 });
    if (id === FAILING_ROW_ID) throw Object.assign(new Error("the store failed"), { statusCode: 500 });
    const redacted = redactedWriteResponse(data);
    return "redactedValues" in redacted ? redacted : undefined;
  }
  static async put(record: any, ctx: any) { lastCall = { resource: "Memory.put", ctx, args: record }; return { ok: true, resource: "Memory.put", agentId: ctx?.request?.tpsAgent, ...redactedWriteResponse(record) }; }
  async put(args: any) { lastCall = { resource: "Memory.put#instance", ctx: this._ctx, args }; return { ok: true, resource: "Memory.put#instance", agentId: this._ctx?.request?.tpsAgent }; }
  static async get(target: any, ctx: any) {
    const id = typeof target === "string" ? target : target?.id;
    lastCall = { resource: "Memory.get", ctx, args: id };
    if (id === "missing-id") return null;
    // flair#2541 — a row whose stored content predates the redaction. The
    // basement/restore re-put is what redacts it, and the reply reports what
    // THAT write stored, never this pre-write value.
    if (id === LEGACY_ROW_ID) {
      return { id, agentId: ctx?.request?.tpsAgent, content: "legacy with REDACT-ME", ok: true, resource: "Memory.get", embedding: [0.11, 0.22, 0.33] };
    }
    if (id === SKILL_ROW_ID) return { id, content: "a skill", tags: ["skill"], visibility: "private", embedding: [0.11], embeddingModel: "a-model" };
    // flair#2537 — a read of the row a redacted write just wrote fails, so a
    // reply that read after the write would surface as a JSON-RPC error.
    if (id === REDACTED_ROW_ID) throw new Error("read after the write");
    // flair#1188 — a real by-id load returns the FULL stored row, INCLUDING the
    // raw `embedding` vector. Modeled here so memory_get's default-strip (and
    // its includeEmbedding opt-in) is exercised against a record that actually
    // carries the vector, not a double that quietly lacks it.
    const rec: any = { id, agentId: ctx?.request?.tpsAgent, content: "existing content", ok: true, resource: "Memory.get", embedding: [0.11, 0.22, 0.33] };
    // includeTrust is folded into the RequestTarget as a plain property by the
    // fixed memory_get (static Cls.get has no opts slot); Memory.get()'s
    // wantsTrust() reads it there and attachTrust() stamps a `trust` block.
    if (target && typeof target === "object" && target.includeTrust === true) rec.trust = { tier: "unverified" };
    return rec;
  }
  static async delete(target: any, ctx: any) {
    const id = typeof target === "string" ? target : target?.id;
    lastCall = { resource: "Memory.delete", ctx, args: id };
    return { ok: true, resource: "Memory.delete", agentId: ctx?.request?.tpsAgent };
  }
  // The #1181 bug, modeled: instance get(<string>) → getProperty → undefined.
  async get(target: any) { lastCall = { resource: "Memory.get#instance-getProperty", ctx: this._ctx, args: target }; return undefined; }
}
// flair#3524 — memory_basement / memory_restore run POST /MemoryArchive, which
// reads the row itself.
class MemoryArchiveMock extends HarperShapedBase {
  async post(args: any) {
    lastCall = { resource: "MemoryArchive.post", ctx: this._ctx, args };
    if (args.id === "missing-id") return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    if (args.id === CHANGED_ROW_ID) return conflict("memory_changed");
    const row = args.id === LEGACY_ROW_ID ? { content: "legacy with REDACT-ME" } : {};
    return { ok: true, resource: "MemoryArchive.post", agentId: this._ctx?.request?.tpsAgent, ...redactedWriteResponse(row) };
  }
}
class SoulMock extends HarperShapedBase {
  // flair#1181 — soul_set now writes through a COLLECTION-bound `post()`
  // (collectionResource(Cls, ctx).post(...)), the same create path as
  // memory_store / workspace_set / orgevent. `isCollection` is recorded so a
  // regression to a bare `new Cls(undefined, ctx).post()` (isCollection false →
  // 405 against real Harper) or back to the unloaded-instance `put()` (throws
  // "Invalid primary key type: undefined") fails this test loudly.
  async post(args: any) { lastCall = { resource: "Soul.post", ctx: this._ctx, args, isCollection: this.isCollection } as any; return { ok: true, resource: "Soul.post", agentId: this._ctx?.request?.tpsAgent }; }
  // The pre-#1181 instance put — left for faithfulness, no longer reached.
  async put(args: any) { lastCall = { resource: "Soul.put#instance", ctx: this._ctx, args }; return { ok: true, resource: "Soul.put#instance", agentId: this._ctx?.request?.tpsAgent }; }
  static async get(target: any, ctx: any) {
    const id = typeof target === "string" ? target : target?.id;
    lastCall = { resource: "Soul.get", ctx, args: id };
    return { ok: true, resource: "Soul.get", id, agentId: ctx?.request?.tpsAgent };
  }
  // The #1181 bug, modeled: instance get(<string>) → getProperty → undefined.
  async get(target: any) { lastCall = { resource: "Soul.get#instance-getProperty", ctx: this._ctx, args: target }; return undefined; }
}

// flair#3555 — the static put returns nothing, as Harper's does for a stored row.
class WorkspaceStateMock extends HarperShapedBase {
  static async put(record: any, ctx: any) { lastCall = { resource: "WorkspaceState.put", ctx, args: record }; return undefined; }
  async post(args: any) { lastCall = { resource: "WorkspaceState.post", ctx: this._ctx, args }; return args?.id; }
}

// ─── Mock harper: Credential + Agent tables ──────────────────────
// Configurable per-test via these mutable fixtures.
let credentials: any[] = [];
let agents: Record<string, any> = {};
const puts: { table: string; record: any; op?: "patch" }[] = [];
// Set to make the resolver's credential lookup / principal read fail.
let credentialSearchError: Error | null = null;
let agentGetError: Error | null = null;
// Set to make the credential's lastUsedAt patch fail.
let credentialPatchError: Error | null = null;
// Counters for the handler's principal lookups (Credential.search, Agent.get), so a refusal can prove it made neither.
let credentialReads = 0;
let agentReads = 0;
/** Per-call search results, an Error is thrown; `null` searches the stored rows, as before. */
let credentialSearchScript: Array<any[] | Error> | null = null;
/** Per-read values for Agent.get; `"fallthrough"` reads the stored row. */
let agentGetScript: any[] | null = null;
/** When set, the Agent table's create throws it. */
let agentCreateFailure: Error | null = null;
/** The row double's installed transaction helper. */
let restoreTransaction: (() => void) | undefined;

/** Store a credential row the way Harper does: a put replaces it, a patch merges into it (and creates it when missing). */
function storeCredential(id: any, fields: any, merge: boolean): void {
  const i = credentials.findIndex((c) => c?.id === id);
  if (i < 0) credentials = [...credentials, { ...fields, id }];
  else credentials = credentials.map((c, j) => (j === i ? (merge ? { ...c, ...fields, id } : { ...fields, id }) : c));
}

/** A Harper search's `conditions` (default operator "and"): the row matches when every condition holds. */
function credentialMatches(row: any, query: any): boolean {
  return (query?.conditions ?? []).every((c: any) => {
    if (c.comparator !== "equals") throw new Error(`fake Credential.search: unsupported comparator ${c.comparator}`);
    return row?.[c.attribute] === c.value;
  });
}

// Constructable no-op base classes so the REAL resource modules (which do
// `class X extends databases.flair.X` or `extends Resource`) link + load — we
// then OVERRIDE them via __setHandlers, so these bases are never actually hit by
// a tool call. They exist only to satisfy the import graph.
class NoopBase { constructor(_id?: any, _ctx?: any) {} }
// flair#3489 slice 2c-iii — the first-use create goes through
// resources/agent-create.ts, which stages through the table and a transaction.
// The two tables below carry the row double's `primaryStore` and `create`, and
// write into the same `puts` this file already asserts on.
const agentRowTable = rowCreateTable(new Map());
const credentialRowTable = rowCreateTable(new Map());
const databasesMock = {
  flair: {
    Credential: Object.assign(class extends NoopBase {}, {
      primaryStore: credentialRowTable.primaryStore,
      create: async (r: any, ctx?: any) => {
        puts.push({ table: "Credential", record: r });
        storeCredential(r.id, r, false);
        return credentialRowTable.create(r, ctx);
      },
      search: async function* (q: any) {
        credentialReads++;
        if (credentialSearchError) throw credentialSearchError;
        const rows = credentialSearchScript ? (credentialSearchScript.shift() ?? []) : credentials;
        if (rows instanceof Error) throw rows;
        for (const c of rows) if (credentialMatches(c, q)) yield c;
      },
      put: async (r: any) => { puts.push({ table: "Credential", record: r }); storeCredential(r.id, r, false); return r; },
      get: async (id: any, _ctx?: any) => credentials.find((c) => c?.id === id) ?? null,
      patch: async (id: any, update: any, _ctx?: any) => {
        if (credentialPatchError) throw credentialPatchError;
        puts.push({ table: "Credential", record: { id, ...update }, op: "patch" });
        storeCredential(id, update, true);
      },
    }),
    Agent: Object.assign(class extends NoopBase {}, {
      primaryStore: agentRowTable.primaryStore,
      create: async (r: any, ctx?: any) => {
        if (agentCreateFailure) throw agentCreateFailure;
        puts.push({ table: "Agent", record: r });
        agents[r.id] = r;
        return agentRowTable.create(r, ctx);
      },
      get: async (id: string) => {
        agentReads++;
        if (agentGetError) throw agentGetError;
        if (agentGetScript && agentGetScript.length > 0) {
          const scripted = agentGetScript.shift();
          if (scripted instanceof Error) throw scripted;
          if (scripted !== "fallthrough") return scripted;
        }
        return agents[id] ?? null;
      },
      put: async (r: any) => { puts.push({ table: "Agent", record: r }); agents[r.id] = r; return r; },
    }),
    Memory: class extends NoopBase {},
    Soul: class extends NoopBase {},
    WorkspaceState: class extends NoopBase {},
    OrgEvent: Object.assign(class extends NoopBase {}, { put: async (r: any) => r }),
    MemoryGrant: { search: async function* () {} },
  },
};
// AttentionQuery.ts `extends Resource` (not a table subclass), so it needs no
// databasesMock.flair entry of its own — only __setHandlers below, same as
// SemanticSearch/BootstrapMemories.
mock.module("harper", () => ({ databases: databasesMock, Resource: NoopBase, server: { http: () => {}, getUser: async () => null } }));

const { mcpHandler, resolveAgentFromSub, PrincipalRefusedError } = await import("../../resources/mcp-handler.ts");
const { MCP_TOOL_SCOPES, MCP_REQUESTED_SCOPES } = await import("../../resources/mcp-tool-scopes.ts");
const { __setHandlers } = await import("../../resources/mcp-tools.ts");

// Inject capture doubles for the delegated handlers via the tools registry —
// NOT `mock.module` on the shared resources/*.ts (which is process-global in bun
// and would leak into every other test file). Restored in afterAll.
const restoreHandlers = __setHandlers({
  SemanticSearch: makeHandlerMock("SemanticSearch.post", "post"),
  Memory: MemoryMock,
  MemoryArchive: MemoryArchiveMock,
  BootstrapMemories: makeHandlerMock("BootstrapMemories.post", "post"),
  Soul: SoulMock,
  WorkspaceState: WorkspaceStateMock,
  OrgEvent: makeHandlerMock("OrgEvent.post", "post"),
  AttentionQuery: makeHandlerMock("AttentionQuery.post", "post"),
  RecordUsage: makeHandlerMock("RecordUsage.post", "post"),
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
// flair#3076: a tools/call runs only when the token grants the tool's scope.
// A request built with a token subject grants the scopes the tools require
// unless the case passes its own `scope`.
const TOOL_SCOPES = "memory:read memory:write principal:read principal:admin";
function post(body: any, mcp?: any) {
  return {
    method: "POST",
    mcp: mcp && !("scope" in mcp) ? { ...mcp, scope: TOOL_SCOPES } : mcp,
    text: async () => JSON.stringify(body),
  };
}
async function parse(res: any) {
  return res?.body ? JSON.parse(res.body) : res;
}

beforeEach(() => {
  lastCall = null;
  credentials = [];
  agents = {};
  puts.length = 0;
  agentRowTable.rows.clear();
  credentialRowTable.rows.clear();
  restoreTransaction = installRowCreateTransaction();
  credentialSearchError = null;
  agentGetError = null;
  credentialPatchError = null;
  credentialReads = 0;
  agentReads = 0;
  credentialSearchScript = null;
  agentGetScript = null;
  agentCreateFailure = null;
  delete process.env.FLAIR_MCP_JIT_PROVISION;
});
afterEach(() => {
  delete process.env.FLAIR_MCP_JIT_PROVISION;
  restoreTransaction?.();
  restoreTransaction = undefined;
});
afterAll(() => {
  restoreHandlers();
});

// ─── tools/list ──────────────────────────────────────────────────────────────
describe("tools/list — the advertised tool definitions", () => {
  it("returns the pinned tool names for a token subject with no principal", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { sub: "s" }));
    const body = await parse(res);
    const names = body.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual([
      "attention",
      "bootstrap",
      "flair_orgevent",
      "flair_workspace_set",
      "memory_basement",
      "memory_delete",
      "memory_get",
      "memory_restore",
      "memory_search",
      "memory_store",
      "memory_update",
      "record_usage",
      "skill_get",
      "skill_search",
      "skill_store",
      "soul_get",
      "team_directory",
    ]);
    // No raw create_/delete_ resource mutators leaked in. (memory_update
    // itself is a curated semantic tool, not a raw `update_<resource>`
    // mutator — it's explicitly allow-listed here rather than excluded.)
    expect(names.some((n: string) => /^(create|delete)_/.test(n))).toBe(false);
  });

  it("omits soul_set for a resolved agent principal, admin or not (flair#2689)", async () => {
    for (const role of ["agent", "admin"]) {
      credentials = [{ id: `cred-${role}`, principalId: `agt_${role}`, kind: "idp", idpSubject: `sub-${role}`, status: "active" }];
      agents = { [`agt_${role}`]: { id: `agt_${role}`, role, status: "active" } };
      const res = await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { sub: `sub-${role}` }));
      const body = await parse(res);
      const names = body.result.tools.map((t: any) => t.name);
      expect(names).not.toContain("soul_set");
      // Every other tool is still advertised: the gate removes soul_set only.
      expect(names).toContain("soul_get");
      expect(names.length).toBe(17);
    }
  });

  it("record_usage schema states the memoryId+memoryIds merge contract (flair#1410)", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { sub: "s" }));
    const body = await parse(res);
    const tool = body.result.tools.find((t: any) => t.name === "record_usage");
    expect(tool.description).toContain("merged");
    expect(tool.description).toContain("union");
    expect(tool.description).toMatch(/memoryId.*memoryIds/);
    expect(tool.inputSchema.properties.memoryId.description).toMatch(/[Mm]erged/);
    expect(tool.inputSchema.properties.memoryIds.description).toMatch(/[Mm]erged/);
  });
});

// ─── tools/list — a caller whose principal cannot be resolved (flair#2760) ───
describe("tools/list — a failed or refused resolution answers the tools/call error (flair#2760)", () => {
  beforeEach(() => {
    credentials = [{ id: "cred_erin", principalId: "agt_erin", kind: "idp", idpSubject: "sub-erin", status: "active" }];
    agents["agt_erin"] = { id: "agt_erin", status: "active" };
  });

  /** A tools/list and a tools/call of a known tool by the same token subject. */
  async function listAndCall(sub: string) {
    const list = await parse(await mcpHandler(post({ jsonrpc: "2.0", id: 21, method: "tools/list" }, { sub })));
    const call = await parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "memory_search", arguments: { query: "hi" } } },
      { sub },
    )));
    return { list, call };
  }

  async function ungatedToolNames(): Promise<string[]> {
    const { TOOLS } = await import("../../resources/mcp-tools.ts");
    return Object.keys(TOOLS).filter((name) => name !== "soul_set").sort();
  }

  it("a failed credential read: tools/list returns the tools/call error and no list, and provisions nothing with JIT on", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchError = new Error("storage unavailable");
    const { list, call } = await listAndCall("sub-erin");
    expect(list.result).toBeUndefined();
    expect(list.id).toBe(21);
    expect(list.error?.code).toBe(-32000);
    expect(list.error?.message).toContain("the credential for this token's subject could not be read");
    expect(list.error).toEqual(call.error);
    expect(lastCall).toBeNull();
    expect(puts).toEqual([]);
  });

  const failures: [string, () => void, number, string][] = [
    ["a failed read of the principal's status", () => { agentGetError = new Error("storage unavailable"); }, -32000, "the status of principal 'agt_erin' could not be read"],
    ["a deactivated principal", () => { agents["agt_erin"] = { id: "agt_erin", status: "deactivated" }; }, -32001, "principal 'agt_erin' is deactivated"],
    ["a credential naming a principal that does not exist", () => { delete agents["agt_erin"]; }, -32001, "principal 'agt_erin', which does not exist"],
    ["a subject whose only credential is revoked", () => { credentials = [{ ...credentials[0], status: "revoked" }]; }, -32001, "cred_erin"],
    [
      "an error that is not a refusal",
      () => { agents["agt_erin"] = { id: "agt_erin", status: "active", get role(): string { throw new Error("unreadable field"); } }; },
      -32000,
      "the token subject could not be resolved to a principal",
    ],
  ];
  for (const [label, arrange, code, text] of failures) {
    it(`${label}: tools/list returns the tools/call error and no list`, async () => {
      arrange();
      const { list, call } = await listAndCall("sub-erin");
      expect(list.result).toBeUndefined();
      expect(list.error?.code).toBe(code);
      expect(list.error?.message).toContain(text);
      expect(list.error).toEqual(call.error);
      expect(lastCall).toBeNull();
    });
  }

  it("an unmapped subject still lists every ungated tool and writes nothing, with JIT on", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const body = await parse(await mcpHandler(post({ jsonrpc: "2.0", id: 22, method: "tools/list" }, { sub: "sub-unmapped" })));
    expect(body.error).toBeUndefined();
    expect(body.result.tools.map((t: any) => t.name).sort()).toEqual(await ungatedToolNames());
    expect(await resolveAgentFromSub("sub-unmapped", undefined, false)).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a mapped, active agent still lists every tool but soul_set", async () => {
    const body = await parse(await mcpHandler(post({ jsonrpc: "2.0", id: 23, method: "tools/list" }, { sub: "sub-erin" })));
    expect(body.error).toBeUndefined();
    expect(body.result.tools.map((t: any) => t.name).sort()).toEqual(await ungatedToolNames());
  });
});

// ─── initialize / ping ───────────────────────────────────────────────────────
describe("protocol handshake", () => {
  it("initialize returns the real package version, not a hardcoded string", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "initialize" }, { sub: "s" }));
    const body = await parse(res);
    expect(body.result.serverInfo.name).toBe("flair");
    // Must be a semver-like string (e.g. "0.33.0"), not the old hardcoded "0.1.0".
    expect(body.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.result.serverInfo.version).not.toBe("0.1.0");
  });
  it("ping → empty result", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 2, method: "ping" }, { sub: "s" }));
    expect((await parse(res)).result).toEqual({});
  });
});

// ─── sub → Agent resolution ──────────────────────────────────────────────────
describe("resolveAgentFromSub", () => {
  it("existing idp Credential → its principalId", async () => {
    credentials = [{ principalId: "agt_alice", kind: "idp", idpSubject: "sub-alice", status: "active" }];
    agents["agt_alice"] = { id: "agt_alice", status: "active" };
    const agent = await resolveAgentFromSub("sub-alice");
    expect(agent).toEqual({ agentId: "agt_alice", isAdmin: false });
  });

  it("admin Agent record → isAdmin true", async () => {
    credentials = [{ principalId: "agt_admin", kind: "idp", idpSubject: "sub-admin", status: "active" }];
    agents["agt_admin"] = { id: "agt_admin", role: "admin", admin: true };
    const agent = await resolveAgentFromSub("sub-admin");
    expect(agent).toEqual({ agentId: "agt_admin", isAdmin: true });
  });

  // flair#941 — this surface used to OR the two admin fields together while the
  // primary HTTP gate read only `role`, so the SAME record was an administrator
  // here and an ordinary agent there. Both now resolve through the one shared
  // predicate. A record carrying only the `admin` mirror was never an admin on
  // the HTTP gate, and is no longer one here either.
  it("a record carrying ONLY the admin mirror is NOT an admin — both surfaces agree", async () => {
    credentials = [{ principalId: "agt_mirror", kind: "idp", idpSubject: "sub-mirror", status: "active" }];
    agents["agt_mirror"] = { id: "agt_mirror", admin: true };
    const agent = await resolveAgentFromSub("sub-mirror");
    expect(agent).toEqual({ agentId: "agt_mirror", isAdmin: false });
  });

  // ─── flair#2503 — the credential-status allowlist ───────────────────────────
  //
  // A Credential is usable only when its status is exactly "active"
  // (src/lib/credential-status-rule.ts, the same predicate the linker uses and
  // XAA's jwt-bearer grant applies). A matching row whose status is "revoked",
  // missing, empty or any other value maps nothing. When it is the subject's
  // only row, as here, resolution is refused by name and nothing is linked or
  // resolved. On origin/main a revoked row was SKIPPED (returning null, so JIT,
  // when enabled, could re-create the mapping) and a principal-bearing row with
  // a missing/unknown status was served as a live mapping.
  for (const [label, status] of [["revoked", "revoked"], ["missing", undefined], ["unknown", "disabled"]] as const) {
    it(`${label} status → refused by name, nothing linked or resolved`, async () => {
      process.env.FLAIR_MCP_JIT_PROVISION = "1"; // JIT ON: a non-active row must not fall through to it
      credentials = [{ id: `cred-${label}`, principalId: "agt_x", kind: "idp", idpSubject: "sub-x", ...(status === undefined ? {} : { status }) }];
      agents["agt_x"] = { id: "agt_x", status: "active" };
      const err = (await resolveAgentFromSub("sub-x").then(() => null, (e) => e)) as (Error & { rpcCode?: number }) | null;
      expect(err, "a non-active mapping must be refused, not resolved").toBeInstanceOf(PrincipalRefusedError);
      expect(err!.rpcCode).toBe(-32001);
      expect(err!.message).toContain(`cred-${label}`); // the actor
      expect(err!.message).toContain(status === undefined ? "no status" : `status "${status}"`); // the state
      expect(err!.message).toContain(`usable only when its status is "active"`); // the rule
      expect(err!.message).toMatch(/re-link/); // the remedy
      expect(puts, "nothing linked (no JIT) or resolved").toHaveLength(0);
      expect(credentials[0].status, "the mapping row is unchanged").toBe(status);
    });
  }

  // A matching row that names no principal maps nothing, whatever its status,
  // and it prevents JIT fallback: JIT provisioning runs only when NO IdP
  // Credential row matches the subject. The resolver scans for an active,
  // principal-bearing row and refuses the call by name only if none maps; here
  // the principal-less row is the subject's only row. The schema requires
  // principalId; the resolver does not rely on that to exclude such a row (the
  // integration suite exercises the empty-string form real storage accepts).
  for (const [label, status] of [["revoked", "revoked"], ["missing", undefined], ["active", "active"]] as const) {
    it(`principal-less row, ${label} status, JIT ON → refused by name; no Agent or Credential written`, async () => {
      process.env.FLAIR_MCP_JIT_PROVISION = "1";
      const row = { id: `cred-nop-${label}`, kind: "idp", idpSubject: "sub-nop", ...(status === undefined ? {} : { status }) };
      credentials = [{ ...row }];
      const err = (await resolveAgentFromSub("sub-nop").then(() => null, (e) => e)) as (Error & { rpcCode?: number }) | null;
      expect(err, "a principal-less row must be refused, not resolved or provisioned").toBeInstanceOf(PrincipalRefusedError);
      expect(err!.rpcCode).toBe(-32001);
      expect(err!.message).toContain(row.id); // the actor
      expect(err!.message).toContain("names no principal"); // the state
      expect(err!.message).toContain(status === undefined ? "no status" : `status "${status}"`);
      expect(err!.message).toMatch(/re-link/); // the remedy
      expect(puts, "no Agent and no Credential were written (JIT did not run)").toHaveLength(0);
      expect(agents, "no principal was created").toEqual({});
      expect(credentials, "the row is unchanged and still the only one").toEqual([row]);
    });
  }

  it("a principal-less row does not hide an ACTIVE principal-bearing mapping for the same subject", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentials = [
      { id: "cred-nop", kind: "idp", idpSubject: "sub-alice", status: "active" },
      { id: "cred-alice", principalId: "agt_alice", kind: "idp", idpSubject: "sub-alice", status: "active" },
    ];
    agents["agt_alice"] = { id: "agt_alice", status: "active" };
    expect(await resolveAgentFromSub("sub-alice")).toEqual({ agentId: "agt_alice", isAdmin: false });
    expect(puts).toHaveLength(0);
  });

  it("unknown sub, JIT OFF → null (DENY, no provisioning)", async () => {
    expect(await resolveAgentFromSub("nobody")).toBeNull();
    expect(puts).toHaveLength(0); // nothing created
  });

  it("unknown sub, JIT ON → provisions a NON-admin Agent + Credential", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const agent = await resolveAgentFromSub("fresh-sub");
    expect(agent).not.toBeNull();
    expect(agent!.isAdmin).toBe(false);
    // Created exactly one Agent + one Credential, both keyed to the sub.
    const agentPut = puts.find((p) => p.table === "Agent");
    const credPut = puts.find((p) => p.table === "Credential");
    expect(agentPut?.record.admin).toBe(false);
    expect(agentPut?.record.kind).toBe("agent");
    expect(credPut?.record.kind).toBe("idp");
    expect(credPut?.record.idpSubject).toBe("fresh-sub");
    expect(credPut?.record.principalId).toBe(agent!.agentId);
  });

  it("empty sub → null", async () => {
    expect(await resolveAgentFromSub("")).toBeNull();
  });

  // ─── flair#718 authorship-provenance: clientId threading ──────────────────
  it("no clientId passed → resolved agent has NO clientId property at all (not stamped as undefined)", async () => {
    credentials = [{ principalId: "agt_alice", kind: "idp", idpSubject: "sub-alice", status: "active" }];
    agents["agt_alice"] = { id: "agt_alice", status: "active" };
    const agent = await resolveAgentFromSub("sub-alice");
    expect(agent).toEqual({ agentId: "agt_alice", isAdmin: false });
    expect("clientId" in (agent as any)).toBe(false);
  });

  it("clientId passed → copied onto the resolved agent unchanged (existing-credential path)", async () => {
    credentials = [{ principalId: "agt_alice", kind: "idp", idpSubject: "sub-alice", status: "active" }];
    agents["agt_alice"] = { id: "agt_alice", status: "active" };
    const agent = await resolveAgentFromSub("sub-alice", "flair_cl_abc123");
    expect(agent).toEqual({ agentId: "agt_alice", isAdmin: false, clientId: "flair_cl_abc123" });
  });

  it("clientId passed on the JIT-provision path is also copied onto the resolved agent", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const agent = await resolveAgentFromSub("fresh-sub-2", "flair_cl_jit");
    expect(agent?.clientId).toBe("flair_cl_jit");
  });
});

// ─── flair#3076: tools/call requires the tool's OAuth scope ───────────────────
describe("tools/call — the token must grant the tool's OAuth scope (flair#3076)", () => {
  const ALL_SCOPES = [
    "memory:read", "memory:write", "memory:admin",
    "principal:read", "principal:admin",
    "connector:read", "connector:admin",
  ];

  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  function callWith(sub: string, scope: unknown, name: string, args: any = {}) {
    return mcpHandler(post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }, { sub, scope }));
  }

  async function expectRefused(res: any, tool: string, required: string): Promise<void> {
    expect(res.status, tool).toBe(403);
    expect(res.headers["WWW-Authenticate"], tool).toMatch(/^Bearer error="insufficient_scope", scope="[^"]+"$/);
    const body = await parse(res);
    expect(body.result, tool).toBeUndefined();
    expect(body.error.code, tool).toBe(-32001);
    expect(body.error.message, tool).toContain(`insufficient_scope: ${tool} requires the '${required}' scope`);
  }

  it("a token that grants every other scope is refused each tool with 403 insufficient_scope naming the tool's scope, before the subject is resolved", async () => {
    // A resolution would read the credential and answer `unavailable`.
    credentialSearchError = new Error("storage unavailable");
    for (const [name, required] of Object.entries(MCP_TOOL_SCOPES)) {
      lastCall = null;
      const res = await callWith("sub-bob", ALL_SCOPES.filter((s) => s !== required).join(" "), name);
      await expectRefused(res, name, required);
      expect(lastCall, name).toBeNull();
    }
  });

  it("a token with no scope claim, or an empty one, is refused each tool, and with JIT on provisions no principal", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    for (const scope of [undefined, ""]) {
      for (const [name, required] of Object.entries(MCP_TOOL_SCOPES)) {
        lastCall = null;
        await expectRefused(await callWith("sub-unmapped", scope, name), name, required);
        expect(lastCall, name).toBeNull();
      }
    }
    expect(puts).toEqual([]);
  });

  it("a token that grants the tool's scope reaches the tool", async () => {
    const res = await callWith("sub-bob", "memory:write", "memory_store", { content: "scoped" });
    expect(res.status).toBe(200);
    const body = await parse(res);
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("Memory.post");
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  it("the requested scopes are the scope of each tool except soul_set", () => {
    const expected = new Set(Object.entries(MCP_TOOL_SCOPES).filter(([name]) => name !== "soul_set").map(([, scope]) => scope));
    expect([...MCP_REQUESTED_SCOPES].sort()).toEqual([...expected].sort());
    expect(MCP_REQUESTED_SCOPES).not.toContain(MCP_TOOL_SCOPES.soul_set);
  });

  it("the challenge names the granted scope tokens, the requested set and the required scope", async () => {
    const res = await callWith("sub-bob", 'memory:read offline_access not"a-token', "memory_store", { content: "x" });
    await expectRefused(res, "memory_store", "memory:write");
    expect(res.headers["WWW-Authenticate"]).toBe(
      'Bearer error="insufficient_scope", scope="memory:read offline_access memory:write principal:read"',
    );
  });
});

// ─── tools/call scoping ──────────────────────────────────────────────────────
describe("tools/call — scopes to the resolved agent (no forging)", () => {
  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  it("memory_search delegates with request.tpsAgent = resolved id", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_search", arguments: { query: "hi", limit: 3 } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(lastCall?.resource).toBe("SemanticSearch.post");
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
    expect(lastCall?.args).toEqual({ q: "hi", limit: 3 });
    expect(body.result.structuredContent.agentId).toBe("agt_bob");
  });

  it("bootstrap response includes flairVersion (flair#831)", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bootstrap", arguments: {} } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    // The delegated request body must NOT carry flairVersion — the
    // documented invariant is that a plain bootstrap delegates a
    // byte-identical body (includeTrust/abstain are opt-in only).
    expect(lastCall?.args).not.toHaveProperty("flairVersion");
    // The RESPONSE is where the agent learns the server version.
    expect(body.result.structuredContent).toHaveProperty("flairVersion");
    expect(typeof body.result.structuredContent.flairVersion).toBe("string");
    expect(body.result.structuredContent.flairVersion.length).toBeGreaterThan(0);
  });

  it("memory_store uses resolved agentId, ignores a forged body agentId", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "x", agentId: "agt_victim" } } },
      { sub: "sub-bob" },
    ));
    // The tool sets agentId from the RESOLVED agent, not the (forged) arg.
    expect(lastCall?.resource).toBe("Memory.post");
    expect(lastCall?.args.agentId).toBe("agt_bob");
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  // ─── flair#991: writer-controlled visibility on the native /mcp surface ────
  //
  // Before this, `grep -c visibility resources/mcp-tools.ts` returned 0: an
  // agent on the built-in /mcp endpoint could not express sharing intent at
  // all, so every memory it wrote took the durability-keyed default (private
  // for the standard durability memory_store sends) with no argument able to
  // change it. The whole writer-controlled sharing model was unreachable from
  // the surface, while packages/flair-mcp's stdio server exposed it fine.
  describe("flair#991 — memory_store carries writer-controlled visibility", () => {
    it("advertises visibility on the tools/list schema, enumerated to the two implemented values", async () => {
      const res = await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { sub: "s" }));
      const body = await parse(res);
      const store = body.result.tools.find((t: any) => t.name === "memory_store");
      const vis = store.inputSchema.properties.visibility;
      expect(vis).toBeDefined();
      // The enum is the discoverability half: an agent reading the schema
      // must not have to guess that "office"/"public" are not tiers.
      expect(vis.enum).toEqual(["private", "shared"]);
      // The durability-keyed default is the thing a caller cannot infer from
      // anywhere else, so the describe string has to name it.
      expect(vis.description).toContain("permanent/persistent -> shared");
      expect(vis.description).toContain("standard/ephemeral -> private");
      // visibility must stay OPTIONAL — requiring it would break every
      // existing caller and force a decision the server already makes well.
      expect(store.inputSchema.required).toEqual(["content"]);
    });

    it("forwards visibility: shared to the Memory write body", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "a team-visible note", visibility: "shared" } } },
        { sub: "sub-bob" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      expect(lastCall?.args.visibility).toBe("shared");
    });

    it("forwards visibility: private to the Memory write body", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "an owner-only note", visibility: "private" } } },
        { sub: "sub-bob" },
      ));
      expect(lastCall?.args.visibility).toBe("private");
    });

    it("omitting visibility leaves it absent from the body entirely (server applies its durability-keyed default)", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "no sharing intent expressed" } } },
        { sub: "sub-bob" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      // Not `undefined` — absent. A key present with an undefined value would
      // still be a body change for a call that expressed no intent.
      expect(lastCall?.args).not.toHaveProperty("visibility");
    });

    // ── A typo must never widen who can read a memory ──────────────────────
    // isPrivateVisibility() is an exact match on "private", so every other
    // string reads as non-private and goes to every agent on the instance.
    // Forwarding an unrecognized value writes an org-readable row the caller
    // believes is owner-only; silently dropping it falls back to the
    // durability default, which for a permanent write is `shared` — the same
    // outcome with nothing left in the record to explain it. Reject.
    for (const bad of ["prvate", "office", "public", "Private", "", 1, true]) {
      it(`rejects visibility ${JSON.stringify(bad)} and performs no write`, async () => {
        lastCall = null;
        const res = await mcpHandler(post(
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "misspelled sharing intent", visibility: bad } } },
          { sub: "sub-bob" },
        ));
        const body = await parse(res);
        if (typeof bad === "string") {
          // An unrecognised string value: the memory_store wrapper's invalid_visibility.
          const payload = body.result.structuredContent ?? body.result;
          expect(JSON.stringify(payload)).toContain("invalid_visibility");
        } else {
          // A non-string value never reaches the tool: tools/call refuses an
          // argument that does not match the declared type.
          expect(body.error?.code).toBe(-32602);
          expect(String(body.error?.message)).toContain('"visibility"');
        }
        // The load-bearing half: nothing reached the Memory resource. A guard
        // that reports an error AFTER writing has prevented nothing.
        expect(lastCall).toBeNull();
      });
    }

    it("an explicit visibility: null is treated as 'no intent expressed', not as an invalid value", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "explicit null", visibility: null } } },
        { sub: "sub-bob" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      expect(lastCall?.args).not.toHaveProperty("visibility");
    });
  });

  // ─── flair#718 authorship-provenance: OAuth client_id → claimedClient ──────
  describe("flair#718 authorship-provenance — claimedClient stamped from the OAuth token's client_id", () => {
    it("memory_store: request.mcp.client_id flows into the body as claimedClient", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "hi" } } },
        { sub: "sub-bob", client_id: "flair_cl_abc123" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      expect(lastCall?.args.claimedClient).toBe("flair_cl_abc123");
    });

    it("memory_store: NO client_id on the token → claimedClient is absent from the body entirely (not undefined)", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "hi" } } },
        { sub: "sub-bob" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      expect(lastCall?.args).not.toHaveProperty("claimedClient");
    });

    it("memory_store: `client_name` on the token is NEVER used — only `client_id` (Sherlock flair#718 binding refinement)", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "hi" } } },
        { sub: "sub-bob", client_name: "My Pretty Claude Desktop" },
      ));
      expect(lastCall?.args).not.toHaveProperty("claimedClient");
    });

    it("memory_store: a non-string client_id on the token is ignored, not coerced/forwarded", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "hi" } } },
        { sub: "sub-bob", client_id: 12345 },
      ));
      expect(lastCall?.args).not.toHaveProperty("claimedClient");
    });

    it("memory_update (default mode): client_id flows into the PATCH body as claimedClient", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: "mem-1", content: "updated" } } },
        { sub: "sub-bob", client_id: "flair_cl_def456" },
      ));
      expect(lastCall?.resource).toBe("Memory.patch");
      expect(lastCall?.args.data).toEqual({ content: "updated", claimedClient: "flair_cl_def456" });
    });

    it("memory_update (preserveHistory mode): client_id flows into the new-version POST body as claimedClient", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: "mem-1", content: "new version", preserveHistory: true } } },
        { sub: "sub-bob", client_id: "flair_cl_ghi789" },
      ));
      expect(lastCall?.resource).toBe("Memory.post");
      expect(lastCall?.args.claimedClient).toBe("flair_cl_ghi789");
    });

    for (const [name, action] of [["memory_basement", "basement"], ["memory_restore", "restore"]] as const) it(`${name}: client_id flows into the body of POST /MemoryArchive as claimedClient, and without one the body names none`, async () => {
      const call = (claims: Record<string, unknown>) => mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id: "mem-1", claimedClient: "forged-client" } } },
        { sub: "sub-bob", ...claims },
      ));
      await call({ client_id: "flair_cl_jkl012" });
      expect(lastCall?.resource).toBe("MemoryArchive.post");
      expect(lastCall?.args).toEqual({ id: "mem-1", action, claimedClient: "flair_cl_jkl012" });
      await call({});
      expect(lastCall?.args).toEqual({ id: "mem-1", action });
    });

    it("a body-supplied claimedClient argument (forgery attempt) is ignored — only the resolved token's client_id is used", async () => {
      await mcpHandler(post(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: "hi", claimedClient: "forged-client" } } },
        { sub: "sub-bob", client_id: "flair_cl_real" },
      ));
      expect(lastCall?.args.claimedClient).toBe("flair_cl_real");
    });
  });

  // flair#3524 — nothing of the row that was read is sent back, so a change that
  // another client makes in between is not undone.
  it("memory_update (default) PATCHes the same id with the new content only", async () => {
    const body = await parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: "mem-1", content: "updated content" } } },
      { sub: "sub-bob" },
    )));
    expect(lastCall?.resource).toBe("Memory.patch");
    expect(lastCall?.args).toEqual({ id: "mem-1", data: { content: "updated content" } });
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toEqual({ id: "mem-1", written: true, deduplicated: false });
  });

  it("memory_update (default) of a skill PUTs the row as read with the new content, without its visibility and vector", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: SKILL_ROW_ID, content: "updated skill" } } },
      { sub: "sub-bob", client_id: "flair_cl_def456" },
    ));
    expect(lastCall?.resource).toBe("Memory.put");
    expect(lastCall?.args).toEqual({ id: SKILL_ROW_ID, content: "updated skill", tags: ["skill"], claimedClient: "flair_cl_def456", updatedAt: expect.any(String) });
  });

  for (const [name, args, error] of [
    ["memory_update", { content: "x" }, "stored_row_changed"], ["memory_basement", {}, "memory_changed"], ["memory_restore", {}, "memory_changed"],
  ] as const) it(`${name}: a 409 for a memory that changed meanwhile says to read it again, in the words of flair-client`, async () => {
    const { MEMORY_CHANGED_MESSAGE } = await import("../../packages/flair-client/src/client.ts");
    const body = await parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id: CHANGED_ROW_ID, ...args } } },
      { sub: "sub-bob" },
    )));
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toEqual({ error, status: 409, message: MEMORY_CHANGED_MESSAGE });
  });

  it("memory_update: a 409 for another reason keeps its own message", async () => {
    const body = await parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: REFUSED_ROW_ID, content: "x" } } },
      { sub: "sub-bob" },
    )));
    expect(body.result.structuredContent).toEqual({ error: "another_reason", status: 409, message: "the row's own message" });
  });

  for (const [name, action] of [["memory_basement", "basement"], ["memory_restore", "restore"]] as const) it(`${name} runs the ${action} of POST /MemoryArchive as the caller; a missing id is a 404`, async () => {
    const run = async (id: string) => (await parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id } } },
      { sub: "sub-bob" },
    )))).result;
    expect((await run("mem-1")).isError).toBe(false);
    expect(lastCall).toMatchObject({ resource: "MemoryArchive.post", args: { id: "mem-1", action }, ctx: { request: { tpsAgent: "agt_bob" } } });
    expect(await run("missing-id")).toMatchObject({ isError: true, structuredContent: { error: "memory not found", status: 404 } });
  });

  it("memory_update (preserveHistory) POSTs a NEW id with supersedes = old id", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: "mem-1", content: "new version", preserveHistory: true } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("Memory.post");
    expect(lastCall?.args.id).not.toBe("mem-1");
    expect(lastCall?.args.supersedes).toBe("mem-1");
    expect(lastCall?.args.content).toBe("new version");
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  it("memory_update on a missing id returns a 404-shaped error, no write attempted", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id: "missing-id", content: "x" } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(lastCall?.resource).toBe("Memory.get");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.status).toBe(404);
  });

  it("memory_update of a memory that is deleted after the read answers the same 404; another failure is not a 404", async () => {
    const run = async (id: string) => parse(await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_update", arguments: { id, content: "x" } } },
      { sub: "sub-bob" },
    )));
    expect((await run(DELETED_ROW_ID)).result).toMatchObject({ isError: true, structuredContent: { error: "memory not found", status: 404 } });
    expect(lastCall?.resource).toBe("Memory.patch");
    expect((await run(FAILING_ROW_ID)).error.message).toContain("the store failed");
  });

  // ─── flair#1181 — by-id reads use the STATIC Cls.get/delete, not an
  // instance new Cls(undefined, ctx).get(id) that getProperty's to undefined ──
  //
  // These are the tool surfaces the connector 404'd on (memory_get, soul_get)
  // or that silently mis-behaved (memory_delete's permanent-guard skipped)
  // because the read never loaded the row. The doubles above are shaped like
  // real Harper (static loads the row; instance-get(<string>) → undefined), so
  // a regression back to the instance pattern fails here. The cross-agent
  // scope proof (own-only, no widening) is in the real-gate integration test
  // test/integration/mcp-byid-read-static-pattern — the double replaces the
  // gate, so scope can only be pinned against a real Memory + makeByIdReadGate.
  it("memory_get (flair#1181) returns the caller's OWN record via the STATIC by-id read, not a 404", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_get", arguments: { id: "mem-own-1" } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    // Dispatched to the STATIC load (resource marker set only by the static get).
    expect(lastCall?.resource).toBe("Memory.get");
    expect(lastCall?.args).toBe("mem-own-1");
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.id).toBe("mem-own-1");
    // Scoped to the caller — identity comes from the resolved agent, never args.
    expect(body.result.structuredContent.agentId).toBe("agt_bob");
    expect(body.result.structuredContent.content).toBe("existing content");
    // flair#1188 — the raw embedding vector is stripped from the default
    // response (it is thousands of noise tokens on a chat surface).
    expect(body.result.structuredContent).not.toHaveProperty("embedding");
  });

  it("memory_get omits the embedding by default but returns it when includeEmbedding=true (flair#1188)", async () => {
    // Default: stripped (asserted in the test above). Opt-in: present.
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_get", arguments: { id: "mem-own-1", includeEmbedding: true } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.id).toBe("mem-own-1");
    // The vector is included only because the caller explicitly asked for it.
    expect(Array.isArray(body.result.structuredContent.embedding)).toBe(true);
    expect(body.result.structuredContent.embedding).toEqual([0.11, 0.22, 0.33]);
  });

  it("memory_get with includeTrust folds the flag into the RequestTarget so the trust block survives (flair#1181/#744)", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_get", arguments: { id: "mem-own-1", includeTrust: true } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    // The static Cls.get has no opts slot; includeTrust must arrive as a plain
    // property on the target object, which Memory.get()'s wantsTrust() reads.
    expect(body.result.structuredContent.trust).toBeDefined();
    expect(body.result.structuredContent.trust.tier).toBe("unverified");
  });

  it("MUTATION GUARD (flair#1181): the pre-fix INSTANCE pattern returns undefined for the caller's own id; the STATIC pattern returns the record", async () => {
    // Proves the double faithfully models Harper's static-vs-instance divergence
    // (so the tests above can catch a regression). Revert memory_get in
    // resources/mcp-tools.ts to `new Cls(undefined, ctx).get(id)` and the
    // positive control above fails with the 404 this asserts the instance path
    // produces.
    const Cls: any = MemoryMock;
    const ctx = { request: { tpsAgent: "agt_bob" } };
    const viaInstance = await new Cls(undefined, ctx).get("mem-own-1");
    expect(viaInstance).toBeUndefined(); // getProperty on an unloaded record
    const viaStatic = await Cls.get("mem-own-1", ctx);
    expect(viaStatic?.id).toBe("mem-own-1");
    expect(viaStatic?.agentId).toBe("agt_bob");
  });

  it("memory_delete (flair#1181) dispatches to the STATIC Cls.delete so Memory.delete()'s permanent-guard load can run", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_delete", arguments: { id: "mem-own-1" } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(lastCall?.resource).toBe("Memory.delete");
    expect(lastCall?.args).toBe("mem-own-1");
    expect(body.result.isError).toBeFalsy();
  });

  it("soul_get (flair#1181) reads the caller's own soul via the STATIC by-id read", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "soul_get", arguments: { key: "role" } } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(lastCall?.resource).toBe("Soul.get");
    // id is derived from the RESOLVED agent (`${agentId}:${key}`), never args.
    expect(lastCall?.args).toBe("agt_bob:role");
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.agentId).toBe("agt_bob");
  });

  it("soul_set POSTs (collection-bound) with id = agentId:key (so soul_get can find it)", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "soul_set", arguments: { key: "role", value: "cofounder" } } },
      { sub: "sub-bob" },
    ));
    // flair#1181 — the write goes through the collection-bound create path
    // (Soul.post via collectionResource), NOT the old unloaded-instance put()
    // that threw "Invalid primary key type: undefined" against a real store.
    expect(lastCall?.resource).toBe("Soul.post");
    expect((lastCall as any)?.isCollection).toBe(true);
    // id is still derived from the RESOLVED agent (`${agentId}:${key}`), never
    // args, so soul_get's `${agentId}:${key}` lookup finds the entry.
    expect(lastCall?.args.id).toBe("agt_bob:role");
    expect(lastCall?.args.agentId).toBe("agt_bob");
    expect(lastCall?.args.key).toBe("role");
    expect(lastCall?.args.value).toBe("cofounder");
  });

  it("flair_orgevent carries NO authorId in the body (attributed from identity)", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flair_orgevent", arguments: { kind: "status", summary: "alive", targets: ["x"] } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("OrgEvent.post");
    expect(lastCall?.args).not.toHaveProperty("authorId");
    expect(lastCall?.args.targetIds).toEqual(["x"]);
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  it("flair_workspace_set (flair#3555) PUTs the whole row under the resolved agent's id and answers with that id", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flair_workspace_set", arguments: { ref: "main", phase: "implement" } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("WorkspaceState.put");
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
    const { timestamp, createdAt, ...row } = lastCall?.args;
    expect(row).toEqual({ id: "agt_bob:main", agentId: "agt_bob", ref: "main", provider: "mcp", phase: "implement" });
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
    expect(createdAt).toBe(timestamp);
    const body = await parse(res);
    expect(body.result.isError).toBe(false);
    expect(body.result.content).toEqual([{ type: "text", text: "agt_bob:main" }]);
  });

  it("flair_workspace_set (flair#3555) takes the owner from the token, not from an agentId or id argument", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flair_workspace_set", arguments: { ref: "main", agentId: "agt_other", id: "agt_other:main" } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("WorkspaceState.put");
    expect(lastCall?.args.id).toBe("agt_bob:main");
    expect(lastCall?.args.agentId).toBe("agt_bob");
  });

  it("attention (flair#677) delegates to AttentionQuery.post with the resolved agent's identity, forwarding entity + days only", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attention", arguments: { entity: "repo:tpsdev-ai/flair", days: 14 } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("AttentionQuery.post");
    expect(lastCall?.args).toEqual({ entity: "repo:tpsdev-ai/flair", days: 14 });
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  it("record_usage (flair#683) delegates to RecordUsage.post with the resolved agent's identity, forwarding memoryIds + attribution — never a forged agentId", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "record_usage", arguments: { memoryIds: ["mem-a", "mem-b"], attribution: "grounded the CP-4 spec" } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("RecordUsage.post");
    expect(lastCall?.args).toEqual({ memoryIds: ["mem-a", "mem-b"], attribution: "grounded the CP-4 spec" });
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_bob");
  });

  it("record_usage accepts the singular memoryId convenience alias", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "record_usage", arguments: { memoryId: "mem-solo" } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("RecordUsage.post");
    expect(lastCall?.args).toEqual({ memoryIds: ["mem-solo"], attribution: undefined });
  });

  it("record_usage MERGES memoryId + memoryIds — singular id not in the array is still forwarded (flair#1410)", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "record_usage", arguments: { memoryId: "mem-solo", memoryIds: ["mem-a", "mem-b"] } } },
      { sub: "sub-bob" },
    ));
    expect(lastCall?.resource).toBe("RecordUsage.post");
    const credited = new Set(lastCall?.args.memoryIds);
    // Powered: this fails if native still prefers memoryIds and drops memoryId.
    expect(credited.has("mem-solo"), "native /mcp must credit the singular memoryId when it is not in memoryIds").toBe(true);
    expect(credited).toEqual(new Set(["mem-a", "mem-b", "mem-solo"]));
  });

  it("record_usage merges overlapping memoryId + memoryIds without duplicating (flair#1410)", async () => {
    await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "record_usage", arguments: { memoryId: "mem-a", memoryIds: ["mem-a", "mem-b"] } } },
      { sub: "sub-bob" },
    ));
    expect(new Set(lastCall?.args.memoryIds)).toEqual(new Set(["mem-a", "mem-b"]));
  });
});

// ─── tools/call denial paths ─────────────────────────────────────────────────
describe("tools/call — denial", () => {
  it("no verified sub → denied, handler never invoked", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_search", arguments: { query: "x" } } },
      {}, // request.mcp present but no sub
    ));
    const body = await parse(res);
    expect(body.error).toBeDefined();
    expect(lastCall).toBeNull();
  });

  it("unresolvable sub (JIT off) → forbidden, handler never invoked", async () => {
    credentials = [];
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_search", arguments: { query: "x" } } },
      { sub: "ghost" },
    ));
    const body = await parse(res);
    expect(body.error.message).toContain("not a provisioned flair agent");
    expect(lastCall).toBeNull();
  });

  it("unknown tool → invalid params, handler never invoked", async () => {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drop_all_tables", arguments: {} } },
      { sub: "sub-bob" },
    ));
    const body = await parse(res);
    expect(body.error.message).toContain("unknown tool");
    expect(lastCall).toBeNull();
  });
});

// ─── protocol errors ─────────────────────────────────────────────────────────
describe("protocol errors", () => {
  it("non-POST → 405", async () => {
    const res = await mcpHandler({ method: "GET", mcp: { sub: "s" } });
    expect(res.status).toBe(405);
  });
  it("invalid JSON → parse error", async () => {
    const res = await mcpHandler({ method: "POST", mcp: { sub: "s" }, text: async () => "{not json" });
    const body = await parse(res);
    expect(body.error.code).toBe(-32700);
  });
  it("non-JSON-RPC object → invalid request", async () => {
    const res = await mcpHandler(post({ hello: "world" }, { sub: "s" }));
    const body = await parse(res);
    expect(body.error.code).toBe(-32600);
  });
  it("unknown method → method not found", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 9, method: "resources/list" }, { sub: "s" }));
    const body = await parse(res);
    expect(body.error.code).toBe(-32601);
  });
});

// ─── Body size cap (flair#1033) ──────────────────────────────────────────────

/** Build a request double with optional headers. */
function requestWithHeaders(body: any, mcp: any, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    mcp,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => JSON.stringify(body),
  };
}

/** Build a request double whose body is a string (simulates a pre-read body). */
function requestWithStringBody(bodyStr: string, mcp: any, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    mcp,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body: bodyStr,
  };
}

/** Build a request double whose body is an async iterable (simulates Harper's RequestBody). */
function requestWithStreamBody(chunks: string[], mcp: any, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    mcp,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body: {
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next: async () => {
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[i++] };
          },
        };
      },
    },
  };
}

describe("body size cap", () => {
  it("rejects when Content-Length exceeds the cap (413, JSON-RPC error)", async () => {
    const bigBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const res = await mcpHandler(requestWithHeaders(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { sub: "s" },
      { "content-length": String(300 * 1024) }, // 300 KB > 256 KB cap
    ));
    expect(res.status).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain("too large");
  });

  it("POSITIVE CONTROL: a request under the cap succeeds", async () => {
    const res = await mcpHandler(requestWithHeaders(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { sub: "s" },
      { "content-length": "128" },
    ));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.result).toEqual({});
  });

  it("rejects an invalid (non-numeric) Content-Length", async () => {
    const res = await mcpHandler(requestWithHeaders(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { sub: "s" },
      { "content-length": "eleventy" },
    ));
    expect(res.status).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("invalid Content-Length");
  });

  it("rejects a negative Content-Length", async () => {
    const res = await mcpHandler(requestWithHeaders(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { sub: "s" },
      { "content-length": "-1" },
    ));
    expect(res.status).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("invalid Content-Length");
  });

  it("rejects a body that exceeds the cap during streaming read (no Content-Length header — chunked encoding path)", async () => {
    // Build a body that's 300 KB — over the 256 KB cap.
    const padding = "x".repeat(300 * 1024);
    const bigPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", padding });
    const res = await mcpHandler(requestWithStreamBody(
      [bigPayload],
      { sub: "s" },
      // No content-length header — simulates chunked transfer encoding.
    ));
    expect(res.status).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain("too large");
  });

  it("POSITIVE CONTROL: streaming read under the cap succeeds (no Content-Length)", async () => {
    const res = await mcpHandler(requestWithStreamBody(
      [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })],
      { sub: "s" },
    ));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.result).toEqual({});
  });

  it("rejects a string body that exceeds the cap", async () => {
    const padding = "x".repeat(300 * 1024);
    const bigPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", padding });
    const res = await mcpHandler(requestWithStringBody(bigPayload, { sub: "s" }));
    expect(res.status).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain("too large");
  });

  it("POSITIVE CONTROL: string body under the cap succeeds", async () => {
    const res = await mcpHandler(requestWithStringBody(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      { sub: "s" },
    ));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.result).toEqual({});
  });

  it("accepts an empty body (no Content-Length, no body bytes)", async () => {
    const res = await mcpHandler(requestWithStreamBody([], { sub: "s" }));
    // Empty body → not valid JSON-RPC → parse error, not a size rejection.
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe(-32700);
  });
});

// ─── principal status on every call ─────────────────────────────────────────
describe("tools/call — the mapped principal must exist and be active on every call dispatched through a credential mapping", () => {
  beforeEach(() => {
    credentials = [{ id: "cred_carol", principalId: "agt_carol", kind: "idp", idpSubject: "sub-carol", status: "active" }];
    agents["agt_carol"] = { id: "agt_carol", status: "active" };
  });

  function callAs(sub: string, name: string, args: any) {
    return mcpHandler(post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }, { sub })).then(parse);
  }

  it("an active principal's call runs", async () => {
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error).toBeUndefined();
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_carol");
  });

  it("a principal record with no status field runs (a missing status counts as active)", async () => {
    agents["agt_carol"] = { id: "agt_carol" };
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error).toBeUndefined();
    expect(lastCall?.ctx.request.tpsAgent).toBe("agt_carol");
  });

  it("a deactivated principal is refused on every tool, naming the principal and the remedy; nothing runs and the credential is not updated", async () => {
    agents["agt_carol"] = { id: "agt_carol", status: "deactivated" };
    const { TOOLS } = await import("../../resources/mcp-tools.ts");
    for (const name of Object.keys(TOOLS)) {
      lastCall = null;
      const body = await callAs("sub-carol", name, {});
      expect(body.result, name).toBeUndefined();
      expect(body.error?.code, name).toBe(-32001);
      expect(body.error?.message, name).toContain("principal 'agt_carol' is deactivated");
      expect(body.error?.message, name).toContain('set its status to "active"');
      expect(lastCall, name).toBeNull();
    }
    expect(puts).toEqual([]);
  });

  it("any status other than active is refused", async () => {
    for (const status of ["suspended", "revoked", "", null]) {
      agents["agt_carol"] = { id: "agt_carol", status };
      lastCall = null;
      const body = await callAs("sub-carol", "memory_search", { query: "hi" });
      expect(body.error?.code, String(status)).toBe(-32001);
      expect(lastCall, String(status)).toBeNull();
    }
  });

  it("a credential that maps to a principal that does not exist is refused", async () => {
    delete agents["agt_carol"];
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error?.code).toBe(-32001);
    expect(body.error?.message).toContain("principal 'agt_carol', which does not exist");
    expect(lastCall).toBeNull();
  });

  it("a failed read of the principal's status refuses the call", async () => {
    agentGetError = new Error("storage unavailable");
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32000);
    expect(body.error?.message).toContain("the status of principal 'agt_carol' could not be read");
    expect(lastCall).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a failed credential lookup refuses the call and does not JIT-provision, even with JIT on", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchError = new Error("storage unavailable");
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32000);
    expect(body.error?.message).toContain("could not be read");
    expect(lastCall).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a deactivated principal is refused, not replaced, when JIT is on", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    agents["agt_carol"] = { id: "agt_carol", status: "deactivated" };
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error?.code).toBe(-32001);
    expect(lastCall).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a call whose tool has run marks the credential used, after the tool ran", async () => {
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("SemanticSearch.post");
    const touched = puts.filter((p) => p.table === "Credential");
    expect(touched.length).toBe(1);
    expect(touched[0].op).toBe("patch");
    expect(Object.keys(touched[0].record).sort()).toEqual(["id", "lastUsedAt"]);
    expect(touched[0].record.id).toBe("cred_carol");
    expect(typeof touched[0].record.lastUsedAt).toBe("string");
  });

  // A tool call that changes the credential while it runs.
  function toolChangingCredential(change: () => void) {
    return __setHandlers({
      SemanticSearch: class extends HarperShapedBase {
        async post() { change(); return { ok: true }; }
      },
    });
  }

  it("a credential revoked while its tool runs stays revoked, and its lastUsedAt is set", async () => {
    const restore = toolChangingCredential(() => storeCredential("cred_carol", { status: "revoked" }, true));
    try {
      const body = await callAs("sub-carol", "memory_search", { query: "hi" });
      expect(body.error).toBeUndefined();
      const stored = credentials.find((c) => c.id === "cred_carol");
      expect(stored?.status).toBe("revoked");
      expect(stored?.principalId).toBe("agt_carol");
      expect(typeof stored?.lastUsedAt).toBe("string");
    } finally {
      restore();
    }
  });

  it("a credential re-linked to another principal while its tool runs keeps the new principalId, and its lastUsedAt is set", async () => {
    const restore = toolChangingCredential(() => storeCredential("cred_carol", { principalId: "agt_dave" }, true));
    try {
      const body = await callAs("sub-carol", "memory_search", { query: "hi" });
      expect(body.error).toBeUndefined();
      const stored = credentials.find((c) => c.id === "cred_carol");
      expect(stored?.principalId).toBe("agt_dave");
      expect(stored?.status).toBe("active");
      expect(typeof stored?.lastUsedAt).toBe("string");
    } finally {
      restore();
    }
  });

  it("a credential deleted while its tool runs is not created again", async () => {
    const restore = toolChangingCredential(() => { credentials = credentials.filter((c) => c.id !== "cred_carol"); });
    try {
      const body = await callAs("sub-carol", "memory_search", { query: "hi" });
      expect(body.error).toBeUndefined();
      expect(credentials.find((c) => c.id === "cred_carol")).toBeUndefined();
      expect(puts).toEqual([]);
    } finally {
      restore();
    }
  });

  it("a failed lastUsedAt update does not change the call's answer", async () => {
    credentialPatchError = new Error("write failed");
    const body = await callAs("sub-carol", "memory_search", { query: "hi" });
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(false);
    expect(lastCall?.resource).toBe("SemanticSearch.post");
    expect(credentials.find((c) => c.id === "cred_carol")?.lastUsedAt).toBeUndefined();
  });

  it("a call whose arguments are rejected leaves the credential's lastUsedAt unchanged", async () => {
    const body = await callAs("sub-carol", "memory_search", {});
    expect(body.error?.code).toBe(-32602);
    expect(lastCall).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a call whose tool throws leaves the credential's lastUsedAt unchanged", async () => {
    const restore = __setHandlers({
      SemanticSearch: class extends HarperShapedBase { async post() { throw new Error("search backend down"); } },
    });
    try {
      const body = await callAs("sub-carol", "memory_search", { query: "hi" });
      expect(body.error?.code).toBe(-32000);
      expect(body.error?.message).toContain("tool execution failed");
      expect(puts).toEqual([]);
    } finally {
      restore();
    }
  });

  it("with JIT on, a first call whose arguments are rejected creates the credential without lastUsedAt", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentials = []; // no credential maps the subject: JIT provisions one
    const body = await callAs("sub-new", "memory_search", {});
    expect(body.error?.code).toBe(-32602);
    expect(lastCall).toBeNull();
    const creds = puts.filter((p) => p.table === "Credential");
    expect(creds.length).toBe(1);
    expect(creds[0].record.idpSubject).toBe("sub-new");
    expect("lastUsedAt" in creds[0].record).toBe(false);
  });

  it("with JIT on, a first call whose tool has run sets the new credential's lastUsedAt after the tool ran", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentials = []; // no credential maps the subject: JIT provisions one
    const seen: { atToolRun: any[] | null } = { atToolRun: null };
    const restore = __setHandlers({
      SemanticSearch: class extends HarperShapedBase {
        async post() {
          seen.atToolRun = puts.filter((p) => p.table === "Credential").map((p) => ({ ...p.record }));
          return { ok: true };
        }
      },
    });
    try {
      const body = await callAs("sub-new", "memory_search", { query: "hi" });
      expect(body.error).toBeUndefined();
      const atToolRun = seen.atToolRun ?? [];
      expect(atToolRun.length).toBe(1);
      expect("lastUsedAt" in atToolRun[0]).toBe(false);
      const creds = puts.filter((p) => p.table === "Credential");
      expect(creds.length).toBe(2);
      expect(creds[1].op).toBe("patch");
      expect(creds[1].record.id).toBe(atToolRun[0].id);
      expect(credentials.find((c) => c.id === atToolRun[0].id)?.idpSubject).toBe("sub-new");
      expect(typeof creds[1].record.lastUsedAt).toBe("string");
    } finally {
      restore();
    }
  });

  it("an unknown tool is refused before the subject is resolved, and nothing is written", async () => {
    const body = await callAs("sub-carol", "no_such_tool", {});
    expect(body.error?.code).toBe(-32602);
    expect(puts).toEqual([]);
  });

  it("resolving an existing mapping writes nothing", async () => {
    expect(await resolveAgentFromSub("sub-carol")).toEqual({ agentId: "agt_carol", isAdmin: false });
    expect(puts).toEqual([]);
  });

  it("resolveAgentFromSub throws the refusal for a deactivated principal and resolves an active one", async () => {
    agents["agt_carol"] = { id: "agt_carol", status: "deactivated" };
    let thrown: unknown;
    try { await resolveAgentFromSub("sub-carol"); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(PrincipalRefusedError);
    expect((thrown as any).rpcCode).toBe(-32001);

    agents["agt_carol"] = { id: "agt_carol", status: "active" };
    expect(await resolveAgentFromSub("sub-carol")).toEqual({ agentId: "agt_carol", isAdmin: false });
  });
});

// ─── tools/call argument types ───────────────────────────────────────────────
describe("tools/call — arguments must match the tool's declared types", () => {
  // A helper, not an inline assignment: TypeScript would otherwise narrow
  // lastCall to null for the rest of the test.
  function resetLastCall() { lastCall = null; }

  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  async function call(name: string, args: any) {
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
      { sub: "sub-bob" },
    ));
    return parse(res);
  }

  const ID_TOOLS = ["memory_get", "memory_update", "memory_basement", "memory_restore", "memory_delete", "skill_get"];
  for (const name of ID_TOOLS) {
    it(`${name}: a non-string or empty id is refused before the tool runs`, async () => {
      for (const id of [42, true, ["m1"], { m: 1 }, ""]) {
        resetLastCall();
        const body = await call(name, { id, content: "x" });
        expect(body.error?.code).toBe(-32602);
        expect(String(body.error?.message)).toContain(`invalid arguments for ${name}`);
        expect(lastCall).toBeNull();
      }
    });
  }

  it("a mistyped optional argument, a mistyped array item and a non-object arguments value are refused", async () => {
    for (const [name, args] of [
      ["memory_search", { query: "hi", limit: "3" }],
      ["memory_store", { content: "x", tags: ["a", 1] }],
      ["memory_search", ["hi"]],
      ["memory_search", { query: { text: "hi" } }],
      ["memory_search", {}],
    ] as const) {
      resetLastCall();
      const body = await call(name, args);
      expect(body.error?.code).toBe(-32602);
      expect(lastCall).toBeNull();
    }
  });

  it("conforming arguments still reach the tool (null optionals are treated as absent)", async () => {
    resetLastCall();
    const body = await call("memory_search", { query: "hi", limit: 3, includeTrust: null });
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("SemanticSearch.post");
  });

  it("a null optional argument is not forwarded to the resource", async () => {
    resetLastCall();
    const body = await call("memory_store", { content: "x", tags: null, type: null });
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("Memory.post");
    // Exactly what an omitted argument gives: the wrapper's default for type,
    // and no tags value (never null).
    expect(lastCall?.args?.tags).toBeUndefined();
    expect(lastCall?.args?.type).toBe("session");
  });

  it("an undeclared id on a tool without an id argument is left to the tool, as before", async () => {
    resetLastCall();
    const body = await call("memory_search", { query: "hi", id: 42 });
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("SemanticSearch.post");
  });
});

describe("checkToolArguments — every native tool's declared property types are enforced", () => {
  it("refuses a wrong-typed value and accepts a right-typed one for every declared property", async () => {
    const { TOOLS } = await import("../../resources/mcp-tools.ts");
    const { checkToolArguments } = await import("../../resources/mcp-tool-arguments.ts");
    const sample: Record<string, any> = { string: "s", number: 1, integer: 1, boolean: true, array: [], object: {} };
    const wrong: Record<string, any> = { string: 1, number: "1", integer: 1.5, boolean: "true", array: {}, object: [] };
    let checked = 0;
    for (const [name, t] of Object.entries<any>(TOOLS)) {
      const schema = t.def.inputSchema ?? {};
      const base: Record<string, any> = {};
      for (const req of schema.required ?? []) {
        const type = schema.properties?.[req]?.type;
        base[req] = sample[Array.isArray(type) ? type[0] : type] ?? "s";
      }
      expect(checkToolArguments(schema, base), `${name} base`).toBeNull();
      for (const [prop, def] of Object.entries<any>(schema.properties ?? {})) {
        const type = Array.isArray(def.type) ? def.type[0] : def.type;
        if (!(type in wrong)) continue;
        expect(checkToolArguments(schema, { ...base, [prop]: sample[type] }), `${name}.${prop} right`).toBeNull();
        expect(checkToolArguments(schema, { ...base, [prop]: wrong[type] }), `${name}.${prop} wrong`).not.toBeNull();
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });
});

describe("checkToolArguments — declared string lengths", () => {
  it("accepts soul_get keys of 1 and 256 Unicode code points and refuses 0 and 257", async () => {
    const { TOOLS } = await import("../../resources/mcp-tools.ts");
    const { checkToolArguments } = await import("../../resources/mcp-tool-arguments.ts");
    const schema = (TOOLS as any).soul_get.def.inputSchema;
    expect(checkToolArguments(schema, { key: "k" })).toBeNull();
    expect(checkToolArguments(schema, { key: "k".repeat(256) })).toBeNull();
    expect(checkToolArguments(schema, { key: "\u{1F600}".repeat(256) })).toBeNull();
    expect(checkToolArguments(schema, { key: "\u{1F600}".repeat(129) })).toBeNull();
    expect(checkToolArguments(schema, { key: "" })).toBe('argument "key" length must be at least 1 Unicode code point');
    expect(checkToolArguments(schema, { key: "k".repeat(257) })).toBe('argument "key" length must be at most 256 Unicode code points');
    expect(checkToolArguments(schema, { key: "\u{1F600}".repeat(257) })).toBe('argument "key" length must be at most 256 Unicode code points');
  });
});

// ─── flair#2537 — write replies report the STORED (redacted) content ──────────
//
// A redacted write's response carries `stored`, the post-redaction text that
// write committed. The /mcp echo takes the text from it and never reads the
// row after the write: MemoryMock's read of the written row throws, so a read
// would turn the reply into a JSON-RPC error. The real-Harper counterpart is
// test/integration/write-reply-redaction-2537.test.ts.
describe("flair#2537 — /mcp write replies report the STORED (redacted) content", () => {
  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  function call(name: string, args: Record<string, unknown>) {
    return mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { sub: "sub-bob" },
    ));
  }

  it("memory_store's echo carries the stored text and the count from the write response, with no read after it", async () => {
    const body = await parse(await call("memory_store", { content: "a note with REDACT-ME inside" }));
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("Memory.post");
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("a note with [redacted] inside");
    expect(echo.redactedValues).toBe(1);
    expect(echo.stored).toBeUndefined();
    expect(echo.contentWithheld).toBeUndefined();
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("memory_update's in-place echo carries the stored text and the count, with no read after the write", async () => {
    const body = await parse(await call("memory_update", { id: "mem-1", content: "update with REDACT-ME inside" }));
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("Memory.patch");
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("update with [redacted] inside");
    expect(echo.redactedValues).toBe(1);
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a count without stored text gives a successful echo with no content and contentWithheld, never the input", async () => {
    const body = await parse(await call("memory_store", { content: "a note with REDACT-ME and WITHHELD" }));
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(false);
    expect(lastCall?.resource).toBe("Memory.post");
    const echo = body.result.structuredContent;
    expect(echo.written).toBe(true);
    expect(echo.content).toBeUndefined();
    expect(echo.contentWithheld).toBe(true);
    expect(echo.redactedValues).toBe(1);
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a `stored` with a summary and no content gives an echo with no text and contentWithheld (flair#2561)", async () => {
    const body = await parse(await call("memory_store", { content: "a note with REDACT-ME and SUMMARY-ONLY" }));
    expect(body.error).toBeUndefined();
    const echo = body.result.structuredContent;
    expect(echo.written).toBe(true);
    expect(echo.contentWithheld).toBe(true);
    expect(echo.redactedValues).toBe(1);
    for (const field of ["content", "summary", "trigger", "stored"]) expect(field in echo, field).toBe(false);
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a `stored` with only the content gives an echo with that content and no summary or trigger (flair#2561)", async () => {
    const body = await parse(await call("memory_store", { content: "a note with REDACT-ME and WITH-SUMMARY" }));
    expect(body.error).toBeUndefined();
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("a note with [redacted] and WITH-SUMMARY");
    expect(echo.contentWithheld).toBeUndefined();
    expect("summary" in echo || "trigger" in echo).toBe(false);
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a write the server did not redact returns its response unchanged", async () => {
    const body = await parse(await call("memory_store", { content: "a plain note" }));
    expect(lastCall?.resource).toBe("Memory.post");
    expect(body.result.structuredContent).toEqual({ ok: true, resource: "Memory.post", agentId: "agt_bob" });
  });
});

// ─── flair#2541 — skill_store / memory_basement / memory_restore write replies ─
//
// A redacted write's response carries `stored`, the post-redaction text that
// write committed. Each tool's /mcp echo takes the text from it, reports the
// count, and makes no read after the write. The real-Harper counterpart is
// test/integration/write-reply-redaction-2541.test.ts.
describe("flair#2541 — /mcp skill_store / memory_basement / memory_restore write echoes", () => {
  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  function call(name: string, args: Record<string, unknown>) {
    return mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { sub: "sub-bob" },
    ));
  }

  it("skill_store's echo carries the stored content and trigger with the count, never the input", async () => {
    const body = await parse(await call("skill_store", { content: "a skill with REDACT-ME", trigger: "when REDACT-ME" }));
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("Memory.post");
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("a skill with [redacted]");
    expect(echo.trigger).toBe("when [redacted]");
    expect(echo.redactedValues).toBe(1);
    expect(echo.stored).toBeUndefined();
    expect(echo.contentWithheld).toBeUndefined();
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("memory_basement's echo carries the stored text the re-put redacted, never the row's pre-write value", async () => {
    const body = await parse(await call("memory_basement", { id: LEGACY_ROW_ID }));
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("MemoryArchive.post");
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("legacy with [redacted]");
    expect(echo.redactedValues).toBe(1);
    expect(echo.stored).toBeUndefined();
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("memory_restore's echo carries the stored text the re-put redacted, never the row's pre-write value", async () => {
    const body = await parse(await call("memory_restore", { id: LEGACY_ROW_ID }));
    expect(body.error).toBeUndefined();
    expect(lastCall?.resource).toBe("MemoryArchive.post");
    const echo = body.result.structuredContent;
    expect(echo.content).toBe("legacy with [redacted]");
    expect(echo.redactedValues).toBe(1);
    expect(echo.stored).toBeUndefined();
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a count without stored text omits the fields and sets contentWithheld, never the input", async () => {
    const body = await parse(await call("skill_store", { content: "a skill with REDACT-ME and WITHHELD" }));
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(false);
    const echo = body.result.structuredContent;
    expect(echo.written).toBe(true);
    expect(echo.content).toBeUndefined();
    expect(echo.contentWithheld).toBe(true);
    expect(echo.redactedValues).toBe(1);
    expect(body.result.content[0].text).not.toContain("REDACT-ME");
  });

  it("a write the server did not redact returns its response unchanged", async () => {
    const body = await parse(await call("memory_basement", { id: "mem-1" }));
    expect(lastCall?.resource).toBe("MemoryArchive.post");
    expect(body.result.structuredContent).toEqual({ ok: true, resource: "MemoryArchive.post", agentId: "agt_bob" });
  });
});

// ─── flair#2575 — the archive tools' contract matches the reply they return ──
//
// `memory_basement` / `memory_restore` answer with the Memory write result
// (`id`, `written`). Their contract must declare
// exactly those required fields, and the shipped reply must carry them. The
// real-Harper counterpart is test/integration/skill-write-redaction-2575.test.ts.
describe("flair#2575 — the archive tools' contract matches their write reply", () => {
  beforeEach(() => {
    credentials = [{ principalId: "agt_bob", kind: "idp", idpSubject: "sub-bob", status: "active" }];
    agents["agt_bob"] = { id: "agt_bob", status: "active" };
  });

  // A MemoryArchive double that answers with the real server's reply shape.
  class ArchiveReply extends HarperShapedBase {
    async post(args: any) {
      lastCall = { resource: "MemoryArchive.post", ctx: this._ctx, args };
      return { id: args?.id, written: true };
    }
  }

  function call(name: string, args: Record<string, unknown>) {
    return mcpHandler(post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { sub: "sub-bob" },
    ));
  }

  for (const name of ["memory_basement", "memory_restore"] as const) {
    it(`${name}: requiredFields are id/written and the reply carries them`, async () => {
      const { TOOLS } = await import("../../resources/mcp-tools.ts");
      const restore = __setHandlers({ MemoryArchive: ArchiveReply as any });
      try {
        const contract = TOOLS[name].contract;
        expect(contract.requiredFields).toEqual(["id", "written"]);
        expect(contract.fieldTypes).toEqual({ id: "string", written: "boolean" });
        const body = await parse(await call(name, { id: "mem-1" }));
        expect(body.error).toBeUndefined();
        const echo = body.result.structuredContent;
        conform(name, echo, contract as any);
        expect(echo.id).toBe("mem-1");
        expect(echo.written).toBe(true);
      } finally {
        restore();
      }
    });
  }
});

// ─── A quarantined OAuth subject is refused before dispatch ──────────────────
//
// The authorization server marks a subject it does not trust with the reserved
// `unverified:` namespace. The /mcp handler must refuse such a subject before
// the body is read, before any JSON-RPC dispatch, and before any principal
// lookup, Credential resolution or JIT provisioning — including when an exact
// Credential mapping exists for it.
describe("a quarantined OAuth subject is refused before dispatch", () => {
  const QUARANTINED = "unverified:someone#0123456789abcdef";
  const CONTAINS_ONLY = "user-unverified:claim";
  // Counts text() calls, so a case can prove the body was never read.
  let bodyReads = 0;
  beforeEach(() => { bodyReads = 0; });

  function quarantinedRequest(method: string, text: () => Promise<string>) {
    return { method: "POST", mcp: { sub: QUARANTINED }, text: async () => { bodyReads++; return text(); } };
  }

  function expectNoReads() {
    expect(credentialReads, "Credential reads").toBe(0);
    expect(agentReads, "Agent reads").toBe(0);
  }

  async function expectQuarantined(res: any) {
    expect(res.status).toBe(401);
    expect(res.headers["WWW-Authenticate"]).toMatch(/^Bearer\s+resource_metadata="[^"]+"$/);
    expect(res.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(res.headers["Access-Control-Expose-Headers"]).toBe("WWW-Authenticate");
    return parse(res);
  }

  it("a quarantined sub is refused 401 invalid_token with the Bearer challenge, and nothing is written or called", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchError = new Error("must not read Credential");
    agentGetError = new Error("must not read Agent");
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "memory_search", arguments: { query: "hello" } } },
      { sub: QUARANTINED },
    ));
    const body = await expectQuarantined(res);
    expect(body.error).toBe("invalid_token");
    expect(lastCall).toBeNull();
    expect(puts).toHaveLength(0);
    expect(agents).toEqual({});
    expect(credentials).toEqual([]);
    expectNoReads();
  });

  it("an exact Credential mapping for the quarantined sub is still refused, with no tool call", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchError = new Error("must not read Credential");
    agentGetError = new Error("must not read Agent");
    credentials = [{ id: "cred-q", principalId: "agt_q", kind: "idp", idpSubject: QUARANTINED, status: "active" }];
    agents["agt_q"] = { id: "agt_q", status: "active" };
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "memory_search", arguments: { query: "hello" } } },
      { sub: QUARANTINED },
    ));
    const body = await expectQuarantined(res);
    expect(body.error).toBe("invalid_token");
    expect(lastCall).toBeNull();
    expect(puts).toHaveLength(0);
    expectNoReads();
  });

  for (const method of ["initialize", "tools/list", "ping", "notifications/initialized"]) {
    it(`${method} with a quarantined sub -> 401 before the body is read`, async () => {
      credentialSearchError = new Error("must not read Credential");
      agentGetError = new Error("must not read Agent");
      const res = await mcpHandler(quarantinedRequest(method, async () => JSON.stringify({ jsonrpc: "2.0", id: 43, method })));
      const body = await expectQuarantined(res);
      expect(body.error).toBe("invalid_token");
      expect(bodyReads, "the request body was not read").toBe(0);
      expect(lastCall).toBeNull();
      expectNoReads();
    });
  }

  it("a quarantined sub with a text() that throws -> 401, and text() is never called", async () => {
    credentialSearchError = new Error("must not read Credential");
    agentGetError = new Error("must not read Agent");
    const res = await mcpHandler(quarantinedRequest("tools/call", async () => { throw new Error("must not read the body"); }));
    const body = await expectQuarantined(res);
    expect(body.error).toBe("invalid_token");
    expect(bodyReads, "text() was not called").toBe(0);
    expectNoReads();
  });

  it("a quarantined sub with invalid JSON -> 401, and text() is never called", async () => {
    credentialSearchError = new Error("must not read Credential");
    agentGetError = new Error("must not read Agent");
    const res = await mcpHandler(quarantinedRequest("tools/call", async () => "{not json"));
    const body = await expectQuarantined(res);
    expect(body.error).toBe("invalid_token");
    expect(bodyReads, "text() was not called").toBe(0);
    expectNoReads();
  });

  it("positive control: a sub that only CONTAINS 'unverified:' later in the string is not refused", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "memory_search", arguments: { query: "hello" } } },
      { sub: CONTAINS_ONLY },
    ));
    expect(res.status).toBe(200);
    expect(lastCall).not.toBeNull();
    const credPut = puts.find((p) => p.table === "Credential");
    expect(credPut?.record.idpSubject).toBe(CONTAINS_ONLY);
  });

  it("positive control: an ordinary sub is still provisioned and calls the tool", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const res = await mcpHandler(post(
      { jsonrpc: "2.0", id: 45, method: "tools/call", params: { name: "memory_search", arguments: { query: "hello" } } },
      { sub: "ordinary-sub" },
    ));
    expect(res.status).toBe(200);
    expect(lastCall).not.toBeNull();
    expect(puts.find((p) => p.table === "Agent")).toBeDefined();
    const credPut = puts.find((p) => p.table === "Credential");
    expect(credPut?.record.idpSubject).toBe("ordinary-sub");
  });
});

// ─── The 401 challenge names the protected-resource metadata URL ──────────────
//
// The URL is the issuer's origin (a path component is dropped) plus
// PRM_PATH and the resource's own `/mcp` path; with no issuer configured the
// path-relative form is the only URL that can be named.
describe("the 401 challenge names the protected-resource metadata URL exactly", () => {
  const savedIssuer = process.env.FLAIR_MCP_ISSUER;
  afterEach(() => {
    if (savedIssuer === undefined) delete process.env.FLAIR_MCP_ISSUER;
    else process.env.FLAIR_MCP_ISSUER = savedIssuer;
  });

  async function challenge(): Promise<string> {
    const res = await mcpHandler({
      method: "POST",
      mcp: { sub: "unverified:someone#0123456789abcdef" },
      text: async () => { throw new Error("must not read the body"); },
    });
    expect(res.status).toBe(401);
    return res.headers["WWW-Authenticate"];
  }

  it("FLAIR_MCP_ISSUER unset -> the path-relative URL", async () => {
    delete process.env.FLAIR_MCP_ISSUER;
    expect(await challenge()).toBe('Bearer resource_metadata="/.well-known/oauth-protected-resource/mcp"');
  });

  it("an issuer with a path -> its origin plus the protected-resource path", async () => {
    process.env.FLAIR_MCP_ISSUER = "https://flair.example:8443/path";
    expect(await challenge()).toBe('Bearer resource_metadata="https://flair.example:8443/.well-known/oauth-protected-resource/mcp"');
  });
});

// ─── flair#3489 slice 2c-iii — the first-use principal ───────────────────────
//
// The Agent row and its IdP Credential row are written by one call
// (resources/agent-create.ts), under a subject lock taken before the Agent id's,
// and both answers go through the same active-principal check. Every -32000 of
// this family carries `data: {retryable: true}`.
describe("first use writes the principal and its credential together", () => {
  const sub = "first-use-sub";
  const credId = (subject: string) => `cred_mcp_${createHash("sha256").update(subject).digest("hex")}`;

  async function callAs(subject: string, tool = "memory_search", args: any = { query: "hi" }) {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 700, method: "tools/call", params: { name: tool, arguments: args } }, { sub: subject }));
    return { res, body: await parse(res) };
  }

  it("stores the exact Agent and Credential rows, the credential id derived from the subject", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const { body } = await callAs(sub);
    expect(body.error).toBeUndefined();
    const agentPuts = puts.filter((p) => p.table === "Agent");
    const credPuts = puts.filter((p) => p.table === "Credential" && p.op !== "patch");
    expect(agentPuts).toHaveLength(1);
    expect(credPuts).toHaveLength(1);
    const agent = agentPuts[0].record;
    expect(Object.keys(agent).sort()).toEqual([
      "admin", "createdAt", "defaultTrustTier", "displayName", "id", "kind", "name",
      "originatorInstanceId", "publicKey", "status", "type", "updatedAt",
    ]);
    expect(agent.kind).toBe("agent");
    expect(agent.type).toBe("agent");
    expect(agent.status).toBe("active");
    expect(agent.admin).toBe(false);
    expect(agent.defaultTrustTier).toBe("unverified");
    expect(agent.publicKey).toBe(`mcp-oauth:${sub}`);
    expect(agent.name).toBe(agent.id);
    expect(agent.displayName).toBe(agent.id);
    expect(agent.createdAt).toBe(agent.updatedAt);
    expect(agent.originatorInstanceId).toBeNull();
    expect(credPuts[0].record).toEqual({
      id: credId(sub),
      principalId: agent.id,
      kind: "idp",
      label: "MCP OAuth (native /mcp)",
      status: "active",
      idpProvider: "mcp-oauth",
      idpSubject: sub,
      createdAt: agent.createdAt,
    });
    expect(body.result.structuredContent.agentId).toBe(agent.id);
  });

  it("a scan under the subject lock that finds a mapped row creates nothing", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchScript = [[], [], [{ id: "cred_late", principalId: "agt_late", kind: "idp", idpSubject: sub, status: "active" }]];
    agents["agt_late"] = { id: "agt_late", status: "active" };
    const { body } = await callAs(sub);
    expect(body.error).toBeUndefined();
    expect(body.result.structuredContent.agentId).toBe("agt_late");
    expect(puts).toEqual([]);
  });

  it("a scan under the subject lock that finds a revoked row is refused and creates nothing", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchScript = [[], [], [{ id: "cred_late", principalId: "agt_late", kind: "idp", idpSubject: sub, status: "revoked" }]];
    const { body } = await callAs(sub);
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain("revoked");
    expect(puts).toEqual([]);
    expect(lastCall).toBeNull();
  });

  it("a mapped row under the derived id that the scans did not return is used", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentials = [{ id: credId(sub), principalId: "agt_derived", kind: "idp", idpSubject: sub, status: "active" }];
    credentialSearchScript = [[], [], []];
    agents["agt_derived"] = { id: "agt_derived", status: "active" };
    const { body } = await callAs(sub);
    expect(body.error).toBeUndefined();
    expect(body.result.structuredContent.agentId).toBe("agt_derived");
    expect(puts.filter((p) => p.op !== "patch")).toEqual([]);
  });

  it("a revoked row under the derived id is the refusal, unchanged", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const stored = { id: credId(sub), principalId: "agt_derived", kind: "idp", idpSubject: sub, status: "revoked" };
    credentials = [stored];
    credentialSearchScript = [[], [], []];
    const { body } = await callAs(sub);
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain("revoked");
    expect(puts).toEqual([]);
    expect(credentials).toEqual([stored]);
    expect(lastCall).toBeNull();
  });

  for (const [label, row] of [
    ["another subject", { kind: "idp", idpSubject: "some-other-subject", status: "active" }],
    ["another kind", { kind: "github", idpSubject: sub, status: "active" }],
  ] as const) {
    it(`a row under the derived id for ${label} is MISMATCH, unchanged`, async () => {
      process.env.FLAIR_MCP_JIT_PROVISION = "1";
      const stored = { id: credId(sub), principalId: "agt_derived", ...row };
      credentials = [stored];
      agents["agt_derived"] = { id: "agt_derived", status: "active" };
      const { body } = await callAs(sub);
      expect(body.error.code).toBe(-32001);
      expect(body.error.message).toBe(
        `forbidden: the Credential '${credId(sub)}' is stored under the id Flair uses for this token's subject, but it is ` +
          "not an IdP credential for that subject, so no principal was created and nothing was written. An operator must " +
          "map the subject with `flair principal link`, or remove that row.",
      );
      expect(body.error.data).toBeUndefined();
      expect(puts).toEqual([]);
      expect(credentials).toEqual([stored]);
      expect(lastCall).toBeNull();
    });
  }
});

describe("first use: BUSY, UNCONFIRMED, and a deactivated new principal", () => {
  const sub = "first-use-busy-sub";
  const BUSY = "unavailable: a principal for this token's subject is being created by another request, so the call was refused. Retry.";
  const UNCONFIRMED = "unavailable: the principal for this token's subject could not be confirmed, so the call was refused. Retry; if this persists, an operator should check the flair server log.";

  async function callAs(subject: string) {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 701, method: "tools/call", params: { name: "memory_search", arguments: { query: "hi" } } }, { sub: subject }));
    return { res, body: await parse(res) };
  }

  it("a subject lock another request holds is BUSY, and no tool ran", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const key = ["flair-mcp-principal", sub];
    expect(credentialRowTable.primaryStore.tryLock(key)).toBe(true);
    try {
      const { body } = await callAs(sub);
      expect(body.error.code).toBe(-32000);
      expect(body.error.message).toBe(BUSY);
      expect(body.error.data).toEqual({ retryable: true });
      expect(lastCall).toBeNull();
      expect(puts).toEqual([]);
    } finally {
      credentialRowTable.primaryStore.unlock(key);
    }
  }, 20_000);

  it("a subject that is already mapped is served without its lock", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentials = [{ id: "cred_dave", principalId: "agt_dave", kind: "idp", idpSubject: "sub-dave", status: "active" }];
    agents["agt_dave"] = { id: "agt_dave", status: "active" };
    const key = ["flair-mcp-principal", "sub-dave"];
    expect(credentialRowTable.primaryStore.tryLock(key)).toBe(true);
    try {
      const { body } = await callAs("sub-dave");
      expect(body.error).toBeUndefined();
      expect(lastCall!.ctx.request.tpsAgent).toBe("agt_dave");
    } finally {
      credentialRowTable.primaryStore.unlock(key);
    }
  }, 20_000);

  it("a create that was not made is UNCONFIRMED with its log line, and no tool ran", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    agentCreateFailure = new Error("agent stage failed\nsecond line");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { body } = await callAs(sub);
      expect(body.error.code).toBe(-32000);
      expect(body.error.message).toBe(UNCONFIRMED);
      expect(body.error.data).toEqual({ retryable: true });
      expect(lastCall).toBeNull();
      expect(puts.filter((p) => p.op !== "patch")).toEqual([]);
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
        "[flair] mcp first use: no principal was created (agent stage failed)",
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("a Credential store without a lock is UNCONFIRMED with its log line, and nothing is written", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const store = databasesMock.flair.Credential.primaryStore;
    (databasesMock.flair.Credential as any).primaryStore = {};
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { body } = await callAs(sub);
      expect(body.error).toEqual({ code: -32000, message: UNCONFIRMED, data: { retryable: true } });
      expect(lastCall).toBeNull();
      expect(puts).toEqual([]);
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
        "[flair] mcp first use: no principal was created (the Credential store has no lock)",
      ]);
    } finally {
      log.mockRestore();
      (databasesMock.flair.Credential as any).primaryStore = store;
    }
  });

  it("an unconfirmed create is UNCONFIRMED with its log line, and no tool ran", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    agentGetScript = [{ id: "agt_somewhere_else", status: "active" }];
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { body } = await callAs(sub);
      expect(body.error.code).toBe(-32000);
      expect(body.error.message).toBe(UNCONFIRMED);
      expect(body.error.data).toEqual({ retryable: true });
      expect(lastCall).toBeNull();
      const id = puts.find((p) => p.table === "Agent")!.record.id;
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
        `[flair] mcp first use: could not confirm the new principal ${id}. Admin promote and rotate-key commands for it are refused until ` +
          `\`flair principal recheck -- ${id}\`, run with the options for this instance, has read the row on this worker, or the worker restarts.`,
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("a principal deactivated right after the create is the existing -32001, and no tool ran", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    agentGetScript = ["fallthrough", { status: "deactivated" }];
    const { body } = await callAs(sub);
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain("is deactivated, so this token can no longer call tools");
    expect(body.error.data).toBeUndefined();
    expect(lastCall).toBeNull();
  });
});

describe("retryable data is on the resolution family's -32000 answers only", () => {
  const RETRYABLE = { retryable: true };
  const failed = () => new Error("test read failure");
  const callAs = async (subject: string, method = "tools/call") => {
    const params = method === "tools/call" ? { name: "memory_search", arguments: { query: "hi" } } : {};
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 704, method, params }, { sub: subject }));
    return { res, error: (await parse(res)).error };
  };
  const mapped = () => {
    credentials = [{ id: "cred_dave", principalId: "agt_dave", kind: "idp", idpSubject: "sub-dave", status: "active" }];
    agents["agt_dave"] = { id: "agt_dave", status: "active" };
  };

  it("a failed read before the dispatch keeps HTTP 503 and retry-after, and carries it", async () => {
    mapped();
    credentialSearchScript = [failed()];
    const { res, error } = await callAs("sub-dave");
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBeDefined();
    expect(error.code).toBe(-32000);
    expect(error.data).toEqual(RETRYABLE);
    expect(lastCall).toBeNull();
  });

  it("a failed credential read, a failed principal read and a failed read under the subject lock carry it", async () => {
    mapped();
    credentialSearchScript = [credentials, failed()];
    const credentialRead = await callAs("sub-dave");
    credentialSearchScript = null;
    agentGetScript = ["fallthrough", failed()];
    const principalRead = await callAs("sub-dave");
    agentGetScript = null;
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    credentialSearchScript = [[], [], failed()];
    const underTheLock = await callAs("sub-new");
    for (const [answer, text] of [
      [credentialRead, "the credential for this token's subject could not be read"],
      [principalRead, "the status of principal 'agt_dave' could not be read"],
      [underTheLock, "the credential for this token's subject could not be read"],
    ] as const) {
      expect(answer.res.status).toBe(200);
      expect(answer.res.headers["retry-after"]).toBeUndefined();
      expect(answer.error.code).toBe(-32000);
      expect(answer.error.message).toContain(text);
      expect(answer.error.data).toEqual(RETRYABLE);
    }
    expect(puts).toEqual([]);
    expect(lastCall).toBeNull();
  });

  it("a failure the resolver has no text for carries it", async () => {
    process.env.FLAIR_MCP_JIT_PROVISION = "1";
    const store = databasesMock.flair.Credential.primaryStore;
    (databasesMock.flair.Credential as any).primaryStore = { tryLock: () => { throw failed(); }, unlock: () => {} };
    try {
      const { res, error } = await callAs("sub-new");
      expect(res.status).toBe(200);
      expect(error.code).toBe(-32000);
      expect(error.message).toContain("the token subject could not be resolved to a principal");
      expect(error.data).toEqual(RETRYABLE);
      expect(puts).toEqual([]);
      expect(lastCall).toBeNull();
    } finally {
      (databasesMock.flair.Credential as any).primaryStore = store;
    }
  });

  it("tool execution failed carries no data", async () => {
    const restore = __setHandlers({
      SemanticSearch: class extends HarperShapedBase { async post() { throw new Error("search backend down"); } },
    });
    credentials = [{ id: "cred_carol", principalId: "agt_carol", kind: "idp", idpSubject: "sub-carol", status: "active" }];
    agents["agt_carol"] = { id: "agt_carol", status: "active" };
    try {
      const res = await mcpHandler(post({ jsonrpc: "2.0", id: 702, method: "tools/call", params: { name: "memory_search", arguments: { query: "hi" } } }, { sub: "sub-carol" }));
      const body = await parse(res);
      expect(body.error.code).toBe(-32000);
      expect(body.error.message).toContain("tool execution failed");
      expect(body.error.data).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("the 413 answer carries no data", async () => {
    const res = await mcpHandler({ method: "POST", mcp: { sub: "s" }, text: async () => "x".repeat(300 * 1024) });
    expect(res.status).toBe(413);
    const body = await parse(res);
    expect(body.error.code).toBe(-32000);
    expect(body.error.data).toBeUndefined();
  });

  it("a -32001 refusal carries no data", async () => {
    const res = await mcpHandler(post({ jsonrpc: "2.0", id: 703, method: "tools/call", params: { name: "memory_search", arguments: { query: "hi" } } }, { sub: "unmapped-sub" }));
    const body = await parse(res);
    expect(body.error.code).toBe(-32001);
    expect(body.error.data).toBeUndefined();
  });
});

describe("native-mapped: requireActivePrincipal decides the second Agent read", () => {
  const callSearch = () =>
    mcpHandler(
      post(
        {
          jsonrpc: "2.0",
          id: 705,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "hi" } },
        },
        { sub: "sub-mapped" },
      ),
    );

  async function expectNativeMappedRefusal(
    secondKind: "surface" | null,
    expectedMessage: string,
    expectedReason: "surface" | "malformed",
  ) {
    agentGetScript = [
      { id: "agt_mapped", kind: "agent", status: "active" },
      { id: "agt_mapped", kind: secondKind, status: "active" },
    ];
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await callSearch();
      const body = await parse(res);
      expect(res.status).toBe(200);
      expect(body.result).toBeUndefined();
      expect(body.error).toEqual({ code: -32001, message: expectedMessage });
      expect(lastCall).toBeNull();
      expect(puts).toEqual([]);
      expect(agentReads).toBe(2);
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
        "[flair] principal policy refused: layer=native-mapped " +
          `principal="agt_mapped" reason=${expectedReason}`,
      ]);
    } finally {
      log.mockRestore();
    }
  }

  beforeEach(() => {
    credentials = [
      {
        id: "cred_mapped",
        principalId: "agt_mapped",
        kind: "idp",
        idpSubject: "sub-mapped",
        status: "active",
      },
    ];
  });

  it("refuses a surface mapped principal at native-mapped", async () => {
    await expectNativeMappedRefusal(
      "surface",
      "forbidden: surface principals are dormant; use a human or agent principal.",
      "surface",
    );
  });

  it("refuses a mapped principal with explicit kind: null at native-mapped", async () => {
    await expectNativeMappedRefusal(
      null,
      "forbidden: the principal's stored kind is not a recognised principal kind, " +
        "so the request was refused; an operator must correct the principal record.",
      "malformed",
    );
  });

  for (const [label, fields] of [
    ["kind: agent", { kind: "agent" }],
    ["kind: human", { kind: "human" }],
    ["no kind", {}],
  ] as const) {
    it(`control: ${label} in both reads calls the tool under the mapped id`, async () => {
      agentGetScript = [
        { id: "agt_mapped", status: "active", ...fields },
        { id: "agt_mapped", status: "active", ...fields },
      ];
      const res = await callSearch();
      const body = await parse(res);
      expect(res.status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBe(false);
      expect(lastCall?.resource).toBe("SemanticSearch.post");
      expect(lastCall?.ctx.request.tpsAgent).toBe("agt_mapped");
      expect(body.result?.structuredContent?.agentId).toBe("agt_mapped");
      expect(agentReads).toBe(2);
    });
  }
});
