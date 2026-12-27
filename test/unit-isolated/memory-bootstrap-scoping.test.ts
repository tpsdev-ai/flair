/**
 * memory-bootstrap-scoping.test.ts — centralized read-scoping unit coverage
 * for resources/MemoryBootstrap.ts.
 *
 * Originally, bootstrap only ever loaded the caller's OWN memories
 * (`record.agentId !== agentId → continue`) — no grant traversal at all, so
 * an agent holding a MemoryGrant on a teammate never saw that teammate's
 * memories through bootstrap (the gap flair#550 was filed against). The
 * original grant-gated read model fixed that via grant-gated cross-agent
 * reads; the within-org-read-open change (see resources/memory-read-scope.ts's
 * module doc) supersedes the grant gate entirely. Bootstrap now resolves its
 * scope through the SAME centralized helper every other read path uses
 * (resources/memory-read-scope.ts resolveReadScope()): own (any visibility)
 * + EVERY other agent's non-private memories — a MemoryGrant is no longer
 * consulted at all.
 *
 * Same in-memory-store mocking technique as memory-integrity.test.ts /
 * semantic-search-scoping.test.ts. This file owns MemoryBootstrap.ts's
 * mock+import exclusively (no other test/unit/ file imports it).
 */
import { afterEach, beforeEach, describe, it, expect, mock, setSystemTime } from "bun:test";
import { cosineSimilarity } from "../../resources/dedup.ts";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;

// Deterministic task-relevance scoring without a real embedding model — same
// technique as test/unit/memory-integrity.test.ts (constant vector → cosine
// 1.0 between any two records using it). MemoryBootstrap.ts's task-relevant
// path (flair-bootstrap-scale-fix: now routed through the shared
// retrieveCandidates() core, resources/semantic-retrieval-core.ts; since
// flair#1246 in the SAME hybrid+q mode memory_search uses) calls
// getEmbedding(currentTask) for the query vector; this mock's Memory.search()
// never annotates $distance (no real HNSW sort), so retrieveCandidates()
// falls back to its point-lookup cosine path (Memory.get(), also mocked
// above), reading `record.embedding` directly off whatever's in the mock
// store. The SAME 128-length vector on both sides gives a deterministic
// cosine 1.0, ranking the record at the top of the fused candidate pool
// (flair#1246 removed the old `_score > 0.3` TASK_RELEVANCE_FLOOR — selection
// is fused rank + budget now). memory-integrity.test.ts's own mock of this module only
// needs "a constant vector returned every call" (never compares its literal
// values against anything) — length differing between the two files' mocks
// doesn't matter to either.
const FAKE_EMBEDDING = [1, ...Array(127).fill(0)];
// flair#504 Phase 2: records the inputType every getEmbedding() call
// receives, so a dedicated test can pin that MemoryBootstrap.ts's
// task-relevance query embed passes 'query' (currentTask is a search query
// against stored memories, never stored content itself).
let taskEmbedding: ((text: string) => number[]) | undefined;
let embedInputTypeCalls: (string | undefined)[] = [];
mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async (_text: string, inputType?: string) => {
    embedInputTypeCalls.push(inputType);
    return taskEmbedding ? taskEmbedding(_text) : FAKE_EMBEDDING;
  },
  getModelId: () => "mock-embedding-model",
  getMode: () => "local",
  EMBEDDING_ENGINE: "gguf", // embedding-space-guard slice 1 — keep mock a superset of consumers' named imports
}));

function matchesCondition(record: any, cond: any): boolean {
  if (cond.operator && Array.isArray(cond.conditions)) {
    const results = cond.conditions.map((c: any) => matchesCondition(record, c));
    return cond.operator === "or" ? results.some(Boolean) : results.every(Boolean);
  }
  const fieldVal = record[cond.attribute];
  // An array attribute (Memory.tags) matches `equals` when any element does.
  if (cond.comparator === "equals" && Array.isArray(fieldVal)) return fieldVal.includes(cond.value);
  if (cond.comparator === "equals") return fieldVal === cond.value;
  if (cond.comparator === "not_equal") return fieldVal !== cond.value;
  return true;
}

// Initialized at module scope: the embedding-space guard's boot pre-warm scans
// `databases.flair.Memory` before the first test runs, and an undefined store
// would make that scan throw and leave the task-relevant leg keyword-only
// (flair#2559). An empty store is vacuously uniform under the stamp check.
let memoryStore: Map<string, any> = new Map();
// flair#2141 — when set, the skill-row read (a Memory search on the `skill`
// tag) fails, for the failed-read case: "call" throws from the search call,
// "iterate" from the first read of its results.
let failSkillRowRead: false | "call" | "iterate" = false;
let memoryGrants: any[];
let soulStore: Map<string, any> = new Map();
let orgEventStore: any[] = [];
// flair#2448 item 3 — the MemoryHostSource pointer rows the gated bootstrap join
// reads. Empty in every pre-#2448 test, so loadPointerRows finds no row (the
// same result as the table being absent) and no other test's bytes change.
let pointerStore: Map<string, any> = new Map();
// flair#2141 S1 — Agent records by id (the org-skill eligibility read) and the
// OrgSkillAssignment rows; `failOrgRead` makes the org-assignment read throw.
let agentStore: Map<string, any> = new Map();
let orgSkillStore: any[] = [];
let failOrgRead = false;
// The Instance rows localInstanceId() reads; `failInstanceRead` makes that read throw.
let instanceRows: any[] = [];
let failInstanceRead = false;
const readPositionStore = new Map<string, any>();

// flair#3664 — when set, a Memory search also applies the query's vectorFilter,
// sort, limit and select. The other tests keep the plain mock, which returns whole rows.
let shapedReads = false;
let memoryQueries: any[] = [];
let relationshipRows: any[] = [];

function shapeRows(records: any[], query: any): any[] {
  let rows = records;
  if (typeof query?.vectorFilter === "function") rows = rows.filter((r) => query.vectorFilter(r));
  const sort = query?.sort;
  if (sort?.attribute === "embedding") {
    const near = (r: any) => cosineSimilarity(sort.target, r.embedding ?? []);
    rows = [...rows].sort((a, b) => near(b) - near(a));
  } else if (sort) {
    const order = sort.descending ? -1 : 1;
    rows = [...rows].sort((a, b) => order * String(a[sort.attribute] ?? "").localeCompare(String(b[sort.attribute] ?? "")));
  }
  if (query?.limit !== undefined) rows = rows.slice(0, query.limit);
  if (!Array.isArray(query?.select)) return rows;
  return rows.map((r) => Object.fromEntries(query.select.filter((k: string) => k in r).map((k: string) => [k, r[k]])));
}

function memorySearchGen(query: any) {
  memoryQueries.push(query);
  const conditions = Array.isArray(query) ? query : Array.isArray(query?.conditions) ? query.conditions : [];
  if (failSkillRowRead && conditions.some((c: any) => c?.attribute === "tags" && c?.value === "skill")) {
    if (failSkillRowRead === "call") throw new Error("skill row read failed");
    return (async function* () { throw new Error("skill row read failed"); })();
  }
  let records = Array.from(memoryStore.values());
  for (const cond of conditions) records = records.filter((r) => matchesCondition(r, cond));
  if (shapedReads) records = shapeRows(records, query);
  async function* gen() {
    for (const r of records) yield r;
  }
  return gen();
}

function emptyGen(): AsyncGenerator<any, void, unknown> {
  async function* gen() {}
  return gen();
}

const databasesMock = {
  flair: {
    // `get` added for the flair-bootstrap-scale-fix refactor: bootstrap's
    // task-relevant candidate pool now goes through the SAME
    // retrieveCandidates() core SemanticSearch.ts uses (resources/
    // semantic-retrieval-core.ts), which point-looks-up a record by id via
    // Memory.get() whenever a search result's $distance is undefined — this
    // mock's memorySearchGen() never annotates $distance (no real HNSW sort),
    // so every task-relevant test below exercises that fallback. Same
    // pattern as test/unit/semantic-search-scoping.test.ts's mock.
    Memory: {
      search: (query: any) => memorySearchGen(query),
      get: async (id: any) => memoryStore.get(typeof id === "string" ? id : id?.id) ?? null,
    },
    MemoryGrant: {
      search: (query: any) => {
        const conditions = Array.isArray(query?.conditions) ? query.conditions : [];
        let grants = memoryGrants.slice();
        for (const cond of conditions) grants = grants.filter((g) => matchesCondition(g, cond));
        async function* gen() {
          for (const g of grants) yield g;
        }
        return gen();
      },
    },
    Soul: {
      search: () => {
        async function* gen() {
          for (const r of soulStore.values()) yield r;
        }
        return gen();
      },
    },
    Agent: { search: () => emptyGen(), get: async (id: any) => agentStore.get(id) ?? null },
    OrgSkillAssignment: {
      search: () => {
        if (failOrgRead) throw new Error("org assignment read failed");
        async function* gen() {
          for (const r of orgSkillStore) yield r;
        }
        return gen();
      },
    },
    Instance: {
      search: () => {
        if (failInstanceRead) throw new Error("instance read failed");
        async function* gen() {
          for (const r of instanceRows) yield r;
        }
        return gen();
      },
    },
    Relationship: {
      search: () => {
        async function* gen() {
          for (const r of relationshipRows) yield r;
        }
        return gen();
      },
    },
    // flair#2448 item 3 — the pointer table the gated bootstrap join reads. Only
    // `search` is reached (loadPointerRows); a row is matched by `memoryId` for
    // both the single-id equals query and the set `or` query.
    MemoryHostSource: {
      search: (query: any) => {
        const conditions = Array.isArray(query?.conditions) ? query.conditions : [];
        const wanted = conditions.filter((c: any) => c?.attribute === "memoryId").map((c: any) => c.value);
        async function* gen() {
          for (const row of pointerStore.values()) {
            if (wanted.length === 0 || wanted.includes(row.memoryId)) yield row;
          }
        }
        return gen();
      },
    },
    OrgEvent: {
      search: (query?: any) => {
        const cond = query?.conditions?.find((c: any) => c.attribute === "createdAt");
        async function* gen() {
          for (const r of orgEventStore) {
            if (cond?.comparator === "greater_than_equal" && r.createdAt < cond.value) continue;
            yield r;
          }
        }
        return gen();
      },
    },
    AgentReadPosition: {
      get: async (id: string) => readPositionStore.get(id) ?? null,
      put: async (row: any) => {
        readPositionStore.set(row.id, { ...row });
        return row;
      },
    },
  },
};

class ResourceBase {}

mock.module("harper", () => ({ databases: databasesMock, Resource: ResourceBase }));

const { BootstrapMemories, formatMemory } = await import("../../resources/MemoryBootstrap.ts");
const { _resetLocalInstanceIdCacheForTests } = await import("../../resources/instance-identity.ts");
const { estimateTokens } = await import("../../resources/token-estimate.ts");

function makeBootstrap(ctxRequest: any) {
  const r: any = new (BootstrapMemories as any)();
  r.getContext = () => ({ request: ctxRequest });
  return r;
}
const agentCtx = (agentId: string, isAdmin = false) => ({ tpsAgent: agentId, tpsAgentIsAdmin: isAdmin });

function reset() {
  memoryStore = new Map();
  shapedReads = false;
  memoryQueries = [];
  relationshipRows = [];
  failSkillRowRead = false;
  memoryGrants = [];
  soulStore = new Map();
  orgEventStore = [];
  pointerStore = new Map();
  agentStore = new Map();
  orgSkillStore = [];
  failOrgRead = false;
  instanceRows = [];
  failInstanceRead = false;
  _resetLocalInstanceIdCacheForTests();
  readPositionStore.clear();
  embedInputTypeCalls = [];
  taskEmbedding = undefined;
}

// formatMemory() (resources/MemoryBootstrap.ts) renders each memory's content
// verbatim into its section, so asserting on `result.context` is a reasonable
// proxy for "was this memory actually surfaced" without reaching into internal
// state. NOTE (#550 design boundary): for a TEAMMATE (grant-visible) record
// that proxy holds ONLY when the record is task-relevant — the permanent /
// recent / predicted sections are own-only, so a teammate record being
// READABLE is decoupled from whether it renders (own-context sections never
// blend in a teammate's record regardless of read-scope). Rendering is
// covered by the #550 describe block further down.
//
// `memoriesAvailable` (flair-bootstrap-scale-fix): no longer a read-scope
// proxy — it's now the OWN-scoped count (agentId==self, a cheap indexed
// seek), replacing the org-wide "own + every readable cross-agent record"
// exact count (computing that exactly WAS the scan this PR removes). The
// tests below assert it as "how many of MY OWN records are available",
// not as a stand-in for whether a cross-agent record is in read-scope —
// that read-scope proof lives in the dedicated e2e coverage
// (test/integration/memory-visibility-scoping-e2e.test.ts).

describe("MemoryBootstrap.post() — centralized read-scoping", () => {
  it("read-scope includes the caller's own memories PLUS any other agent's non-private memory — no grant required (within-org-read-open)", async () => {
    reset();
    memoryStore.set("m1", { id: "m1", agentId: "agent-1", content: "MY-OWN-FINDING", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });
    memoryStore.set("m2", { id: "m2", agentId: "agent-other", content: "NOT-MINE-BUT-ORG-OPEN-FINDING", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" }); // no visibility field
    memoryStore.set("m3", { id: "m3", agentId: "agent-other", content: "NOT-MINE-PRIVATE-FINDING", visibility: "private", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });

    const b = makeBootstrap(agentCtx("agent-1"));
    const res: any = await b.post({ agentId: "agent-1", includeSoul: false });
    expect(res.context).toContain("MY-OWN-FINDING");
    // m2 is in read-scope (memoriesAvailable) but — per the #550 own-context
    // design boundary — a teammate record only RENDERS via the task-relevant
    // "Teammate findings" section; with no currentTask here it doesn't bleed
    // into the reader's own-context sections. m3 (private) never enters
    // scope at all.
    expect(res.context).not.toContain("NOT-MINE-BUT-ORG-OPEN-FINDING");
    expect(res.context).not.toContain("NOT-MINE-PRIVATE-FINDING");
    // flair-bootstrap-scale-fix: `memoriesAvailable` is now the OWN-scoped
    // count (agentId==self, a cheap indexed seek), not the org-wide
    // scope-wide count — computing the scope-wide figure exactly WAS the
    // scan this PR removes. Only m1 (own) counts; m2 (cross-agent, in
    // read-scope but not own) no longer inflates this number.
    expect(res.memoriesAvailable).toBe(1);
  });

  it("a grant-holder's read-scope now includes the owner's SHARED memory (the flair#550 gap this closes) — but it does NOT bleed into own-context sections", async () => {
    reset();
    memoryStore.set("shared-1", { id: "shared-1", agentId: "agent-owner", content: "TEAMMATE-SHARED-FINDING", visibility: "shared", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false }); // no currentTask
    // The SHARED memory is readable (open-within-org) but it's the OWNER's,
    // not the reader's — `memoriesAvailable` is now own-scoped
    // (flair-bootstrap-scale-fix), and the reader owns zero records here.
    expect(res.memoriesAvailable).toBe(0);
    // ... and the #550 design boundary ALSO keeps it out of the reader's OWN
    // permanent/recent/predicted view — with no currentTask, its only surface
    // (the task-relevant "Teammate findings" section) is inactive, so it
    // renders nowhere. This is the non-bleed guarantee.
    expect(res.context).not.toContain("TEAMMATE-SHARED-FINDING");
  });

  it("private-exclusion: a grant-holder does NOT see the owner's PRIVATE memory", async () => {
    reset();
    memoryStore.set("private-1", { id: "private-1", agentId: "agent-owner", content: "TEAMMATE-PRIVATE-NOTE", visibility: "private", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false });
    expect(res.context).not.toContain("TEAMMATE-PRIVATE-NOTE");
    expect(res.memoriesAvailable).toBe(0);
  });

  it("no-visibility-field invariant: a grant-holder's read-scope includes a NO-visibility-field owner record (absent reads as shared) — but it too stays out of own-context sections", async () => {
    reset();
    memoryStore.set("legacy-1", { id: "legacy-1", agentId: "agent-owner", content: "LEGACY-PRE-MIGRATION-FINDING", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" }); // no visibility field
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "search" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false });
    // The no-visibility-field invariant lives at the READ-SCOPE layer: an absent
    // visibility field reads as shared, so the legacy record is READABLE by
    // the grantee (see the dedicated read-scope e2e coverage in
    // test/integration/memory-visibility-scoping-e2e.test.ts for the
    // read-path proof). `memoriesAvailable` (flair-bootstrap-scale-fix) is
    // now own-scoped, though, and the reader owns zero records here — the
    // legacy record is the OWNER's, not the reader's, so it doesn't count.
    // Rendering is still own-only, so with no currentTask it doesn't bleed
    // into the reader's own-context view either.
    expect(res.memoriesAvailable).toBe(0);
    expect(res.context).not.toContain("LEGACY-PRE-MIGRATION-FINDING");
  });

  it("within-org-read-open: an ungranted owner's SHARED memory is readable, though it still doesn't bleed into own-context sections without a currentTask", async () => {
    reset();
    memoryStore.set("shared-no-grant", { id: "shared-no-grant", agentId: "agent-owner", content: "SHARED-BUT-UNGRANTED", visibility: "shared", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });

    const b = makeBootstrap(agentCtx("agent-stranger"));
    const res: any = await b.post({ agentId: "agent-stranger", includeSoul: false });
    expect(res.context).not.toContain("SHARED-BUT-UNGRANTED");
    // `memoriesAvailable` is own-scoped (flair-bootstrap-scale-fix) — the
    // reader (agent-stranger) owns zero records; the shared record is the
    // OWNER's. The read-scope proof itself (that this record is reachable
    // at all) lives in the dedicated e2e coverage, not this cosmetic count.
    expect(res.memoriesAvailable).toBe(0);
  });

  it("private-exclusion still holds without a grant: a stranger's read-scope never includes another agent's PRIVATE memory", async () => {
    reset();
    memoryStore.set("private-no-grant", { id: "private-no-grant", agentId: "agent-owner", content: "PRIVATE-AND-UNGRANTED", visibility: "private", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });

    const b = makeBootstrap(agentCtx("agent-stranger"));
    const res: any = await b.post({ agentId: "agent-stranger", includeSoul: false });
    expect(res.context).not.toContain("PRIVATE-AND-UNGRANTED");
    expect(res.memoriesAvailable).toBe(0);
  });

  it("the caller always sees its own private memory through bootstrap", async () => {
    reset();
    memoryStore.set("mine-private", { id: "mine-private", agentId: "agent-1", content: "MY-OWN-PRIVATE-NOTE", visibility: "private", durability: "permanent", createdAt: "2026-01-01T00:00:00Z" });

    const b = makeBootstrap(agentCtx("agent-1"));
    const res: any = await b.post({ agentId: "agent-1", includeSoul: false });
    expect(res.context).toContain("MY-OWN-PRIVATE-NOTE");
  });
});

// ─── flair#550 — teammate findings attribution + "Teammate findings" section ─
//
// The read-scoping above already made any other in-org agent's non-private
// memory reachable through bootstrap's read scope (open-within-org — no
// MemoryGrant required); these tests cover the PRESENTATION gap: (1)
// formatMemory() attributes a cross-agent record with "[via <ownerId>]" and
// composes with the safety wrap, and (2) the currentTask-scored path splits
// by origin into sections.relevant (own) vs the new sections.teammate (any
// other in-org agent's non-private record), never mixing them, and never
// letting a teammate's PRIVATE memory reach the scored path at all (that
// exclusion, re-asserted here as a guard on the NEW split code).
//
// Most tests below still seed a MemoryGrant alongside the memories — that's
// incidental (this file was written before #578 moved reads from grant-gated
// to open-within-org) and no longer load-bearing: resolveReadScope() never
// consults MemoryGrant for reads anymore. The dedicated "no grant at all"
// tests further down (search for "NO MemoryGrant") are the ones that actually
// prove the open-within-org model — a grant's presence or absence must not
// change whether a non-private record surfaces, or whether a private one
// stays hidden.
//
// All records below carry embedding: FAKE_EMBEDDING so they rank at the top
// of the task-relevant pool (deterministic cosine 1.0 against any currentTask
// — mocked getEmbedding returns the same vector, see top of file). createdAt
// is pinned far in the past so nothing here is ever swept into the
// recent/permanent sections instead — the point is to isolate the
// task-relevant scored path exclusively.
const OLD_DATE = "2020-01-01T00:00:00Z";

describe("MemoryBootstrap.post() — flair#550 teammate-findings attribution + section", () => {
  it("formatMemory attributes a grant-visible teammate SHARED memory with [via <ownerId>]", async () => {
    reset();
    // A teammate record only RENDERS via the task-relevant teammate section
    // (own-context sections are own-only), so make it task-relevant: embedding
    // + currentTask (mocked getEmbedding → cosine 1.0 tops the fused pool).
    memoryStore.set("shared-attr", {
      id: "shared-attr", agentId: "agent-owner", content: "TEAMMATE-ATTR-FINDING",
      visibility: "shared", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).toContain("[via agent-owner] TEAMMATE-ATTR-FINDING");

    // flair#504 Phase 2: currentTask is a search QUERY against stored
    // memories, never stored content — MemoryBootstrap.ts's task-relevance
    // embed call site must pass 'query'.
    expect(embedInputTypeCalls.length).toBeGreaterThan(0);
    expect(embedInputTypeCalls.every((t) => t === "query")).toBe(true);
  });

  it("the caller's own memory renders WITHOUT any [via ...] attribution (unchanged)", async () => {
    reset();
    memoryStore.set("own-attr", {
      id: "own-attr", agentId: "agent-1", content: "MY-OWN-UNATTRIBUTED-FINDING",
      durability: "permanent", createdAt: "2026-01-01T00:00:00Z",
    });

    const b = makeBootstrap(agentCtx("agent-1"));
    const res: any = await b.post({ agentId: "agent-1", includeSoul: false });
    // durability: "permanent" → 🔒 tag (see formatMemory's tag selection).
    expect(res.context).toContain("🔒 MY-OWN-UNATTRIBUTED-FINDING");
    expect(res.context).not.toContain("[via");
  });

  it("attribution composes with the safety wrap — a flagged teammate memory shows BOTH", async () => {
    reset();
    // Task-relevant (embedding + currentTask) so the flagged teammate record
    // reaches the teammate section where it renders — see the note above.
    memoryStore.set("shared-flagged", {
      id: "shared-flagged", agentId: "agent-owner", content: "TEAMMATE-FLAGGED-FINDING",
      visibility: "shared", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
      _safetyFlags: ["prompt_injection"],
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    // Both markers present ...
    expect(res.context).toContain("[⚠️ SAFETY:");
    expect(res.context).toContain("[via agent-owner]");
    expect(res.context).toContain("TEAMMATE-FLAGGED-FINDING");
    // ... and the attribution is INSIDE the safety wrapper (attribution is
    // baked into `base` before wrapUntrusted() wraps it), not appended after.
    const safetyStart = res.context.indexOf("[⚠️ SAFETY:");
    const safetyEnd = res.context.indexOf("[/SAFETY]");
    const viaIdx = res.context.indexOf("[via agent-owner]");
    expect(viaIdx).toBeGreaterThan(safetyStart);
    expect(viaIdx).toBeLessThan(safetyEnd);
  });

  it("a task-relevant teammate SHARED memory lands in the new 'Teammate findings' section, attributed", async () => {
    reset();
    memoryStore.set("teammate-task", {
      id: "teammate-task", agentId: "agent-owner", content: "TEAMMATE-TASK-RELEVANT-FINDING",
      visibility: "shared", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).toContain("## Teammate findings relevant to your task");
    expect(res.context).toContain("[via agent-owner] TEAMMATE-TASK-RELEVANT-FINDING");
    expect(res.sections.teammate).toBe(1);
    expect(res.sections.relevant).toBe(0);
  });

  it("the agent's OWN task-relevant memory lands in 'relevant', never 'teammate'", async () => {
    reset();
    memoryStore.set("own-task", {
      id: "own-task", agentId: "agent-grantee", content: "MY-OWN-TASK-RELEVANT-FINDING",
      durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).toContain("## Relevant Knowledge");
    expect(res.context).toContain("📝 MY-OWN-TASK-RELEVANT-FINDING");
    expect(res.context).not.toContain("## Teammate findings relevant to your task");
    expect(res.sections.relevant).toBe(1);
    expect(res.sections.teammate).toBe(0);
  });

  it("own + teammate task-relevant findings both surface, correctly split, in one bootstrap", async () => {
    reset();
    memoryStore.set("own-task-2", {
      id: "own-task-2", agentId: "agent-grantee", content: "MIXED-OWN-FINDING",
      durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryStore.set("teammate-task-2", {
      id: "teammate-task-2", agentId: "agent-owner", content: "MIXED-TEAMMATE-FINDING",
      visibility: "shared", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).toContain("📝 MIXED-OWN-FINDING");
    expect(res.context).toContain("[via agent-owner] MIXED-TEAMMATE-FINDING");
    expect(res.sections.relevant).toBe(1);
    expect(res.sections.teammate).toBe(1);
  });

  it("guard: a teammate's PRIVATE memory never reaches the task-relevant scored path (the private-exclusion invariant holds under the new split)", async () => {
    reset();
    memoryStore.set("teammate-private-task", {
      id: "teammate-private-task", agentId: "agent-owner", content: "TEAMMATE-PRIVATE-TASK-FINDING",
      visibility: "private", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).not.toContain("TEAMMATE-PRIVATE-TASK-FINDING");
    expect(res.context).not.toContain("## Teammate findings relevant to your task");
    expect(res.sections.teammate).toBe(0);
  });

  // ─── Open-within-org: the actual flair#550 gap this PR closes ─────────────
  // The tests above all seed a MemoryGrant alongside the memories, which is
  // incidental (pre-#578 authoring) — resolveReadScope() never consults
  // MemoryGrant for reads anymore. These two tests are the load-bearing
  // proof: a non-private teammate finding surfaces with ZERO grant records
  // in the store at all (`memoryGrants` stays empty — `reset()` sets it to
  // `[]` and nothing here pushes to it), and a private one still never does.

  it("a non-private teammate memory surfaces in 'Teammate findings' when task-relevant — NO MemoryGrant exists at all (open-within-org, the flair#550 gap)", async () => {
    reset();
    // No memoryGrants.push() anywhere in this test — agent-owner and
    // agent-grantee have never had any grant relationship. Under the old
    // grant-gated model this record would never have entered read-scope;
    // under open-within-org it's non-private, so it's readable by any
    // verified in-org agent regardless.
    memoryStore.set("ungranted-shared-task", {
      id: "ungranted-shared-task", agentId: "agent-owner", content: "UNGRANTED-TEAMMATE-TASK-FINDING",
      visibility: "shared", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).toContain("## Teammate findings relevant to your task");
    expect(res.context).toContain("[via agent-owner] UNGRANTED-TEAMMATE-TASK-FINDING");
    expect(res.sections.teammate).toBe(1);
  });

  it("a teammate's PRIVATE memory NEVER surfaces even with NO MemoryGrant and no relationship at all (the security invariant: private stays owner-only, unconditionally)", async () => {
    reset();
    // Same "no grant ever existed" setup as above, but this record is
    // private — the ONE exception open-within-org carves out. This is the
    // explicit security-invariant test: a caller must never see a private
    // memory that isn't theirs, regardless of any grant history.
    memoryStore.set("ungranted-private-task", {
      id: "ungranted-private-task", agentId: "agent-owner", content: "UNGRANTED-TEAMMATE-PRIVATE-FINDING",
      visibility: "private", durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    expect(res.context).not.toContain("UNGRANTED-TEAMMATE-PRIVATE-FINDING");
    expect(res.context).not.toContain("## Teammate findings relevant to your task");
    expect(res.sections.teammate).toBe(0);
    expect(res.memoriesAvailable).toBe(0);
  });

  it("no currentTask, no teammate matches → the 'Teammate findings' header never renders (empty section renders nothing)", async () => {
    reset();
    memoryStore.set("shared-no-task", {
      id: "shared-no-task", agentId: "agent-owner", content: "SHARED-NO-TASK-QUERY",
      visibility: "shared", durability: "permanent", createdAt: "2026-01-01T00:00:00Z",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false }); // no currentTask
    expect(res.context).not.toContain("## Teammate findings relevant to your task");
    expect(res.sections.teammate).toBe(0);
  });

  // ─── Own-context sections are OWN-ONLY (the design-correction boundary) ─────
  // `activeMemories` carries grant-visible teammate records; the
  // permanent / recent / predicted sections must NOT blend them into the
  // reader's own working context. Grant-visibility feeds ONLY the
  // task-relevant "Teammate findings" surface (or an explicit memory_search).

  it("a teammate's grant-visible PERMANENT memory does NOT appear in the reader's Core Principles (permanent) section", async () => {
    reset();
    // Give the reader an OWN permanent memory too, so the section renders and
    // we're asserting the teammate one is absent from a LIVE section (not just
    // that the section is empty).
    memoryStore.set("own-perm", {
      id: "own-perm", agentId: "agent-grantee", content: "MY-OWN-PERMANENT-RULE",
      durability: "permanent", createdAt: "2026-01-01T00:00:00Z",
    });
    memoryStore.set("teammate-perm", {
      id: "teammate-perm", agentId: "agent-owner", content: "TEAMMATE-PERMANENT-RULE",
      visibility: "shared", durability: "permanent", createdAt: "2026-01-01T00:00:00Z",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false }); // no currentTask
    expect(res.context).toContain("## Core Principles");
    expect(res.context).toContain("MY-OWN-PERMANENT-RULE");         // own → renders
    expect(res.context).not.toContain("TEAMMATE-PERMANENT-RULE");   // teammate → no bleed
    // `memoriesAvailable` is own-scoped (flair-bootstrap-scale-fix) — only
    // own-perm counts; teammate-perm is the OWNER's, readable but not owned.
    expect(res.memoriesAvailable).toBe(1);
  });

  it("a teammate's grant-visible RECENT memory does NOT appear in the reader's Recent Context section", async () => {
    reset();
    const recentDate = new Date(Date.now() - 3600_000).toISOString(); // 1h ago — inside the 48h window
    memoryStore.set("own-recent", {
      id: "own-recent", agentId: "agent-grantee", content: "MY-OWN-RECENT-NOTE",
      durability: "standard", createdAt: recentDate,
    });
    memoryStore.set("teammate-recent", {
      id: "teammate-recent", agentId: "agent-owner", content: "TEAMMATE-RECENT-NOTE",
      visibility: "shared", durability: "standard", createdAt: recentDate,
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false }); // no currentTask
    expect(res.context).toContain("## Recent Context");
    expect(res.context).toContain("MY-OWN-RECENT-NOTE");        // own → renders
    expect(res.context).not.toContain("TEAMMATE-RECENT-NOTE");  // teammate → no bleed
  });

  it("a teammate's grant-visible subject-tagged memory does NOT appear in the reader's Predicted Context section", async () => {
    reset();
    memoryStore.set("own-subj", {
      id: "own-subj", agentId: "agent-grantee", content: "MY-OWN-SUBJECT-NOTE",
      durability: "standard", subject: "billing", createdAt: "2026-01-01T00:00:00Z",
    });
    memoryStore.set("teammate-subj", {
      id: "teammate-subj", agentId: "agent-owner", content: "TEAMMATE-SUBJECT-NOTE",
      visibility: "shared", durability: "standard", subject: "billing", createdAt: "2026-01-01T00:00:00Z",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({ agentId: "agent-grantee", includeSoul: false, subjects: ["billing"] });
    expect(res.context).toContain("## Predicted Context");
    expect(res.context).toContain("MY-OWN-SUBJECT-NOTE");       // own → renders
    expect(res.context).not.toContain("TEAMMATE-SUBJECT-NOTE"); // teammate → no bleed
  });

  it("a teammate's grant-visible PERMANENT memory that IS task-relevant surfaces in 'Teammate findings' (not 'Core Principles')", async () => {
    reset();
    // durability: "permanent" — proves the teammate surface is by ORIGIN, not
    // durability: a permanent-durability teammate record is excluded from the
    // (own-only) permanent section yet still reaches the scored teammate path.
    memoryStore.set("teammate-perm-task", {
      id: "teammate-perm-task", agentId: "agent-owner", content: "TEAMMATE-PERMANENT-TASK-FINDING",
      visibility: "shared", durability: "permanent", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model",
    });
    memoryGrants.push({ granteeId: "agent-grantee", ownerId: "agent-owner", scope: "read" });

    const b = makeBootstrap(agentCtx("agent-grantee"));
    const res: any = await b.post({
      agentId: "agent-grantee", includeSoul: false, currentTask: "investigate the thing",
    });
    // Surfaces in the teammate section, attributed ...
    expect(res.context).toContain("## Teammate findings relevant to your task");
    expect(res.context).toContain("[via agent-owner] TEAMMATE-PERMANENT-TASK-FINDING");
    expect(res.sections.teammate).toBe(1);
    // ... and never in Core Principles (the permanent section stayed own-only,
    // which here is empty → no header at all).
    expect(res.context).not.toContain("## Core Principles");
    expect(res.sections.permanent).toBe(0);
  });
});

// flair#1371 — soul admission used to decide a drop (count, charge, context
// pointer) and then ship the full key→value map anyway. The discriminating
// check is shipped-vs-counted (`sections.soul === |soul| keys`), not the
// #1290 token-ledger tolerance (an uncharged small item hides inside it).
describe("MemoryBootstrap.post() — soul admission vs shipped map (flair#1371)", () => {
  function seedSoul(agentId: string, key: string, value: string) {
    soulStore.set(`${agentId}:${key}`, { id: `${agentId}:${key}`, agentId, key, value });
  }

  it("a decided soul drop is absent from the shipped map; sections.soul matches the keys", async () => {
    reset();
    const agentId = "agent-soul-1371";
    // Four entries mirroring the live 0.48.0 case. `role` is priority 0; the
    // rest share default priority 50 and keep insertion order after the sort.
    seedSoul(agentId, "role", "r".repeat(40));
    seedSoul(agentId, "security-context", "s".repeat(80));
    seedSoul(agentId, "user", "u".repeat(80));
    seedSoul(agentId, "flair-usage", "f".repeat(80));

    const b = makeBootstrap(agentCtx(agentId));
    const wide: any = await b.post({
      agentId, maxTokens: 4000, includeContext: false,
    });
    expect(Object.keys(wide.soul).sort()).toEqual(
      ["flair-usage", "role", "security-context", "user"],
    );
    expect(wide.sections.soul).toBe(4);
    expect(Object.keys(wide.soul).length).toBe(wide.sections.soul);

    // soulMaxTokens = floor(200 * 0.4) = 80. role + security-context + user
    // fit; flair-usage does not, and remaining room is < 100 chars so the
    // loop skips rather than truncates — a decided drop.
    const tight: any = await b.post({
      agentId, maxTokens: 200, includeContext: false,
    });
    expect(tight.sections.soul, "tight budget must drop at least one soul entry").toBeLessThan(4);
    expect(tight.sections.soul, "sections.soul must equal shipped soul keys").toBe(Object.keys(tight.soul).length);
    expect(
      tight.soul["flair-usage"],
      "the dropped flair-usage entry must not ship in the structured map",
    ).toBeUndefined();
    expect(tight.soul.role, "higher-priority role still ships").toBe("r".repeat(40));
    expect(tight.context, "context pointer must describe the shipped count").toContain(
      `${tight.sections.soul} soul entries`,
    );
    expect(tight.soulTokens, "dropped entry must not be charged").toBeLessThan(wide.soulTokens);
  });
});


describe("task recall under pinned-context pressure (#1431)", () => {
  for (const includeContext of [false, true]) {
    for (const includeTrust of [false, true]) {
      it(`selects different facts for different tasks (prose=${includeContext}, trust=${includeTrust})`, async () => {
        reset();
        const agentId = "task-budget";
        soulStore.set("identity", { agentId, key: "identity", value: "Release engineer" });
        soulStore.set("workspace", { agentId, key: "workspace-rules", value: "Boilerplate. ".repeat(1000) });
        for (let i = 0; i < 40; i++) memoryStore.set(`pin-${i}`, {
          id: `pin-${i}`, agentId, content: "Standing principle. ".repeat(20),
          durability: "permanent", createdAt: OLD_DATE,
        });
        const otherVector = [0, 1, ...Array(126).fill(0)];
        taskEmbedding = (text) => text === "release" ? FAKE_EMBEDDING : otherVector;
        for (const [id, embedding] of [["release", FAKE_EMBEDDING], ["backup", otherVector]] as const) {
          memoryStore.set(id, { id, agentId, content: `${id} essential fact. `.repeat(28),
            durability: "standard", createdAt: OLD_DATE, embedding });
        }
        const b = makeBootstrap(agentCtx(agentId));
        const args = { agentId, maxTokens: 1500, includeContext, includeTrust };
        const release = await b.post({ ...args, currentTask: "release" });
        const backup = await b.post({ ...args, currentTask: "backup" });
        expect(release.memories.some((m: any) => m.id === "release")).toBe(true);
        expect(backup.memories.some((m: any) => m.id === "backup")).toBe(true);
        expect(release.memories.map((m: any) => m.id)).not.toEqual(backup.memories.map((m: any) => m.id));
        for (const result of [release, backup]) {
          expect(result.soul).toEqual({ identity: "Release engineer" });
          expect(result.sections.permanent).toBeGreaterThan(0);
          expect(result.memoriesIncluded + result.memoriesTruncated).toBeLessThanOrEqual(result.memoriesAvailable);
          expect(new Set(result.memories.map((m: any) => m.id)).size).toBe(result.memories.length);
        }
        const noTask = await b.post(args);
        expect(noTask.sections.relevant).toBe(0);
        expect(noTask.sections.permanent).toBeGreaterThan(release.sections.permanent);
      });
    }
  }
});


describe("task allowance fallback (#1431)", () => {
  it("returns unused space to pinned memories when embeddings fail", async () => {
    reset();
    const agentId = "no-embed";
    for (let i = 0; i < 20; i++) memoryStore.set(`pin-${i}`, {
      id: `pin-${i}`, agentId, content: "Standing principle. ".repeat(20),
      durability: "permanent", createdAt: OLD_DATE,
    });
    taskEmbedding = () => { throw new Error("model unavailable"); };
    const b = makeBootstrap(agentCtx(agentId));
    const args = { agentId, maxTokens: 1500, includeSoul: false, includeContext: false };
    const baseline = await b.post(args);
    const failed = await b.post({ ...args, currentTask: "release" });
    expect(failed.memories).toEqual(baseline.memories);
    expect(failed.taskRetrievalHint).toContain("embedding unavailable");
    const blank = await b.post({ ...args, currentTask: "   " });
    expect(blank.memories).toEqual(baseline.memories);
    expect(blank.taskRetrievalHint).toBeUndefined();
    expect(blank.currentTaskHint).toBeDefined();
  });

  it("explains zero budget and an empty candidate pool", async () => {
    reset();
    const b = makeBootstrap(agentCtx("empty"));
    const zero = await b.post({ agentId: "empty", currentTask: "release", maxTokens: 0 });
    expect(zero.taskRetrievalHint).toContain("no content budget");
    expect(embedInputTypeCalls).toHaveLength(0);
    const empty = await b.post({ agentId: "empty", currentTask: "release", maxTokens: 1500 });
    expect(empty.taskRetrievalHint).toContain("no visible active candidates");
  });
});


describe("small task budgets (#1431)", () => {
  it("retrieves below the former 200-token gate and reports records that cannot fit", async () => {
    reset();
    memoryStore.set("small", { id: "small", agentId: "small-budget", content: "Check the CI date.",
      durability: "standard", createdAt: OLD_DATE, embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model" });
    const b = makeBootstrap(agentCtx("small-budget"));
    const small = await b.post({ agentId: "small-budget", currentTask: "CI date", maxTokens: 180, includeSoul: false });
    expect(small.memories.map((m: any) => m.id)).toContain("small");
    memoryStore.get("small").content = "Large fact. ".repeat(500);
    const large = await b.post({ agentId: "small-budget", currentTask: "CI date", maxTokens: 180, includeSoul: false });
    expect(large.memories).toHaveLength(0);
    expect(large.memoriesTruncated).toBe(1);
    expect(large.taskRetrievalHint).toContain("did not fit");
  });
});

describe("MemoryBootstrap.post() — org-event watermark path (flair#931)", () => {
  const nowIso = () => new Date().toISOString();
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

  it("uses the watermark (not a silent cap of 10): leftover events set eventsHasMore", async () => {
    reset();
    for (let i = 0; i < 15; i++) {
      orgEventStore.push({
        id: `evt-${String(i).padStart(2, "0")}`,
        authorId: "writer",
        kind: "a2a.message",
        summary: `handoff ${i}`,
        createdAt: hoursAgo(15 - i),
        targetIds: ["boot-agent"],
      });
    }
    const b = makeBootstrap(agentCtx("boot-agent"));
    const res: any = await b.post({ agentId: "boot-agent", includeSoul: false, includeContext: false });
    expect(res.eventWatermark).toBeTruthy();
    expect(res.events.length).toBe(10);
    expect(res.eventsHasMore).toBe(true);
    expect(res.eventsRemaining).toBe(5);
    expect(readPositionStore.has("boot-agent:org-event")).toBe(true);
  });

  it("event older than the retired 24h window but newer than watermark is returned", async () => {
    reset();
    const { recordPosition } = await import("../../resources/agent-read-position-lib.ts");
    const watermarkAt = hoursAgo(72);
    readPositionStore.set("boot-agent:org-event", {
      id: "boot-agent:org-event",
      agentId: "boot-agent",
      stream: "org-event",
      position: recordPosition({ createdAt: watermarkAt, id: "wm" }),
      updatedAt: nowIso(),
    });
    orgEventStore.push({
      id: "old-handoff",
      authorId: "writer",
      kind: "a2a.message",
      summary: "pick this up",
      createdAt: hoursAgo(36),
      targetIds: ["boot-agent"],
    });
    const b = makeBootstrap(agentCtx("boot-agent"));
    const res: any = await b.post({ agentId: "boot-agent", includeSoul: false, includeContext: false });
    expect(res.events.map((e: any) => e.id)).toContain("old-handoff");
    expect(res.eventsHasMore).toBe(false);
  });

  it("optional lastBootAt still floors the indexed seek (legacy / probe)", async () => {
    reset();
    orgEventStore.push({
      id: "before-boot",
      authorId: "writer",
      kind: "status",
      summary: "too old",
      createdAt: "2020-01-01T00:00:00.000Z",
      targetIds: [],
    });
    orgEventStore.push({
      id: "after-boot",
      authorId: "writer",
      kind: "status",
      summary: "in window",
      createdAt: hoursAgo(1),
      targetIds: [],
    });
    const b = makeBootstrap(agentCtx("boot-agent"));
    const res: any = await b.post({
      agentId: "boot-agent",
      includeSoul: false,
      includeContext: false,
      lastBootAt: hoursAgo(2),
    });
    const ids = res.events.map((e: any) => e.id);
    expect(ids).toContain("after-boot");
    expect(ids).not.toContain("before-boot");
  });
});

// flair#1431 — bootstrap shipped the same IDENTITY.md body three times
// (`identity`, a second `identity`, and `identity-file`) and `user-context`
// twice: different soul keys holding byte-identical content. Byte-identical
// soul entries must collapse to one, so the always-on budget is not spent
// re-saying the same thing.
describe("MemoryBootstrap.post() — verbatim soul duplicates collapse (flair#1431)", () => {
  it.each([false, true])("keeps the priority winner when reversed=%s", async (reverse) => {
    reset();
    const agentId = "agent-soul-1730";
    const keys = ["identity", "identity-file"];
    if (reverse) keys.reverse();
    for (const key of keys) seedSoul(agentId, key, "SAME_SOUL_BODY");
    const res: any = await makeBootstrap(agentCtx(agentId)).post({ agentId, maxTokens: 6000, includeContext: true });
    expect(res.soul).toEqual({ identity: "SAME_SOUL_BODY" });
    expect(res.context.split("SAME_SOUL_BODY").length - 1).toBe(1);
  });

  function seedSoul(agentId: string, key: string, value: string) {
    soulStore.set(`${agentId}:${key}`, { id: `${agentId}:${key}`, agentId, key, value });
  }

  it("drops byte-identical soul entries across different keys (identity/identity-file, user-context x2)", async () => {
    reset();
    const agentId = "agent-soul-1431";
    const IDENTITY_BODY = "IDENTITY_BODY_MARKER_UNIQUE";
    const USER_BODY = "USER_BODY_MARKER_UNIQUE";
    seedSoul(agentId, "identity", IDENTITY_BODY);
    seedSoul(agentId, "identity-file", IDENTITY_BODY); // same body, different key
    seedSoul(agentId, "user-context", USER_BODY);
    soulStore.set(`${agentId}:user-context:dup`, { id: `${agentId}:user-context:dup`, agentId, key: "user-context", value: USER_BODY });

    const b = makeBootstrap(agentCtx(agentId));
    const res: any = await b.post({ agentId, maxTokens: 6000, includeContext: true });

    // The duplicate body must render exactly once, not three times.
    const occurrences = res.context.split("IDENTITY_BODY_MARKER").length - 1;
    expect(occurrences).toBe(1);
    expect(res.context.split("USER_BODY_MARKER").length - 1).toBe(1);
    // ...and the shipped structured map must match the counted sections.
    expect(res.sections.soul).toBe(Object.keys(res.soul).length);
    expect(res.sections.soul).toBe(2);
    expect(res.soul["identity-file"], "the duplicate key must not ship").toBeUndefined();
    expect(res.soul.identity).toBe(IDENTITY_BODY);
  });
});

// flair#1433 — Active Skills through the real bootstrap payload. Pure-module
// cases live in test/unit/skill-provenance.test.ts; these pin that
// MemoryBootstrap.post() actually ships the stated outcome.
function seedAssignment(row: {
  id: string;
  agentId: string;
  value: string;
  priority?: string;
  source?: string;
}) {
  soulStore.set(row.id, {
    id: row.id,
    agentId: row.agentId,
    key: "skill-assignment",
    value: row.value,
    priority: row.priority ?? "standard",
    metadata: row.source ? JSON.stringify({ source: row.source }) : undefined,
  });
}

// A skill-tagged Memory row named `name` (skill_store folds the name into
// metadata). Persistent skills default to shared visibility.
function seedSkillRow(row: {
  id: string;
  agentId: string;
  name: string;
  visibility?: string;
  createdAt?: string;
  content?: string;
  trigger?: string;
}) {
  memoryStore.set(row.id, {
    id: row.id,
    agentId: row.agentId,
    tags: ["skill"],
    metadata: JSON.stringify({ name: row.name, description: `about ${row.name}` }),
    content: row.content ?? `procedure for ${row.name}`,
    trigger: row.trigger ?? `when ${row.name} applies`,
    durability: "persistent",
    visibility: row.visibility ?? "shared",
    createdAt: row.createdAt ?? "2026-01-01T00:00:00.000Z",
    archived: false,
  });
}

function activeSkillsBlock(ctx: string): string {
  const start = ctx.indexOf("## Active Skills");
  if (start === -1) return "";
  const next = ctx.indexOf("\n## ", start + 1);
  return next === -1 ? ctx.slice(start) : ctx.slice(start, next);
}

describe("MemoryBootstrap.post() — skill provenance and conflict (flair#1433)", () => {
  const KNOWN_TMP =
    "/tmp/harperfast-skills-inspect/package/harper-best-practices/SKILL.md";
  const NPM_SOURCE = "npm:@harperfast/skills@1.4.2@1.4.2";

  it("negative control: a normally-installed, non-conflicting skill loads silently", async () => {
    reset();
    seedAssignment({
      id: "ok",
      agentId: "flint",
      value: "harperfast-skills",
      source: NPM_SOURCE,
    });
    seedSkillRow({ id: "skill-harperfast", agentId: "flint", name: "harperfast-skills" });
    const res: any = await makeBootstrap(agentCtx("flint")).post({
      agentId: "flint",
      includeSoul: true,
      includeContext: true,
    });
    expect(res.context).toContain("## Active Skills");
    expect(res.context).toContain(`- harperfast-skills (standard priority, source: ${NPM_SOURCE})`);
    expect(res.context).not.toContain("SKILL_CONFLICT");
    expect(res.context).not.toContain("refused");
    expect(res.sections.skills).toBe(1);
    expect(res.skillDiagnostics).toEqual([]);
  });

  it("a /tmp inspect path is not loaded as durable provenance; the diagnostic names the path", async () => {
    reset();
    seedAssignment({
      id: "tmp",
      agentId: "flint",
      value: "harper-best-practices",
      source: KNOWN_TMP,
    });
    seedSkillRow({ id: "skill-hbp", agentId: "flint", name: "harper-best-practices" });
    const res: any = await makeBootstrap(agentCtx("flint")).post({
      agentId: "flint",
      includeSoul: true,
      includeContext: true,
    });
    expect(res.skills).toEqual([]);
    expect(res.skillDiagnostics).toHaveLength(1);
    expect(res.skillDiagnostics[0].decision).toBe("refused");
    expect(res.skillDiagnostics[0].source).toBe(KNOWN_TMP);
    expect(res.skillDiagnostics[0].reason).toContain("non-durable source");
    expect(res.skillDiagnostics[0].reason).toContain(KNOWN_TMP);
    expect(res.context).not.toContain("## Active Skills");
  });

  it("equal-priority same-identity conflict refuses the load; outcome is stated and order-independent", async () => {
    reset();
    seedAssignment({
      id: "z-later",
      agentId: "flint",
      value: "harperfast-skills",
      source: "npm:@harperfast/skills@2.0.0",
    });
    seedAssignment({
      id: "a-earlier",
      agentId: "flint",
      value: "harperfast-skills",
      source: NPM_SOURCE,
    });
    seedSkillRow({ id: "skill-harperfast", agentId: "flint", name: "harperfast-skills" });
    const first: any = await makeBootstrap(agentCtx("flint")).post({
      agentId: "flint",
      includeSoul: true,
      includeContext: true,
    });
    reset();
    seedAssignment({
      id: "a-earlier",
      agentId: "flint",
      value: "harperfast-skills",
      source: NPM_SOURCE,
    });
    seedAssignment({
      id: "z-later",
      agentId: "flint",
      value: "harperfast-skills",
      source: "npm:@harperfast/skills@2.0.0",
    });
    seedSkillRow({ id: "skill-harperfast", agentId: "flint", name: "harperfast-skills" });
    const second: any = await makeBootstrap(agentCtx("flint")).post({
      agentId: "flint",
      includeSoul: true,
      includeContext: true,
    });
    expect(first.skills).toEqual([]);
    expect(first.skillDiagnostics.map((d: any) => d.decision)).toEqual(["refused", "refused"]);
    expect(first.skillDiagnostics.map((d: any) => d.source)).toEqual(["npm:@harperfast/skills@1.4.2@1.4.2", "npm:@harperfast/skills@2.0.0"]);
    expect(first.skillDiagnostics[0].reason).toContain("equal-priority tie");
    expect(first.skillDiagnostics).toEqual(second.skillDiagnostics);
    expect(first.context).not.toContain("## Active Skills");
  });

  it("check 4: two different names at the same priority both load with no SKILL_CONFLICT (live #1433 false-positive shape)", async () => {
    reset();
    seedAssignment({
      id: "best-practices",
      agentId: "flint",
      value: "harper-best-practices",
      source: "/opt/flair/skills/harper-best-practices/SKILL.md",
    });
    seedAssignment({
      id: "pkg",
      agentId: "flint",
      value: "harperfast-skills",
      source: NPM_SOURCE,
    });
    seedSkillRow({ id: "skill-hbp", agentId: "flint", name: "harper-best-practices" });
    seedSkillRow({ id: "skill-harperfast", agentId: "flint", name: "harperfast-skills" });
    const res: any = await makeBootstrap(agentCtx("flint")).post({
      agentId: "flint",
      includeSoul: true,
      includeContext: true,
    });
    const block = activeSkillsBlock(res.context);
    expect(block).toContain("- harper-best-practices (standard priority");
    expect(block).toContain(`- harperfast-skills (standard priority, source: ${NPM_SOURCE})`);
    expect(block).not.toContain("SKILL_CONFLICT");
    expect(res.sections.skills).toBe(2);
    expect(res.skillDiagnostics).toEqual([]);
  });
});

// flair#2141 S1b — the structured skills manifest. The pure resolver rules are
// in test/unit/skill-manifest.test.ts; these drive MemoryBootstrap.post().
describe("MemoryBootstrap.post() — skills manifest (flair#2141 S1b)", () => {
  const SOURCE = "npm:@example/skills@1.0.0";

  // One winner, one superseded, one equal-priority tie, one unresolved name.
  function seedMixedAssignments() {
    seedAssignment({ id: "win", agentId: "agent-a", value: "alpha", priority: "high", source: SOURCE });
    seedAssignment({ id: "lose", agentId: "agent-a", value: "alpha", priority: "low", source: SOURCE });
    seedAssignment({ id: "tie-1", agentId: "agent-a", value: "beta", source: "npm:@example/beta@1" });
    seedAssignment({ id: "tie-2", agentId: "agent-a", value: "beta", source: "npm:@example/beta@2" });
    seedAssignment({ id: "missing", agentId: "agent-a", value: "gamma" });
    seedSkillRow({ id: "skill-alpha", agentId: "agent-a", name: "alpha" });
    seedSkillRow({ id: "skill-beta", agentId: "agent-a", name: "beta" });
  }

  it("includeSoul:false still returns the resolved manifest and diagnostics; refused, tied and unresolved skills appear only in diagnostics", async () => {
    reset();
    seedMixedAssignments();
    soulStore.set("role", { id: "role", agentId: "agent-a", key: "role", value: "ROLE-PROSE-MARKER" });
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({
      agentId: "agent-a",
      includeSoul: false,
      includeContext: true,
    });
    expect(res.skills).toEqual([
      { name: "alpha", skillId: "skill-alpha", scope: "own", priority: "high", source: SOURCE },
    ]);
    const diag = res.skillDiagnostics.map((d: any) => `${d.name}:${d.decision}`);
    expect(diag).toEqual(["alpha:superseded", "beta:refused", "beta:refused", "gamma:unresolved"]);
    const shipped = new Set(res.skills.map((s: any) => s.name));
    for (const d of res.skillDiagnostics) {
      if (d.name !== "alpha") expect(shipped.has(d.name), `${d.name} must not ship in skills`).toBe(false);
    }
    // includeSoul:false keeps omitting the soul prose and the structured map.
    expect(res.soul).toEqual({});
    expect(res.context).not.toContain("ROLE-PROSE-MARKER");
    expect(res.context).not.toContain("## Active Skills");
  });

  it("includeContext:false (the /mcp default) returns the manifest, and the prose carries no skills section", async () => {
    reset();
    seedMixedAssignments();
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({
      agentId: "agent-a",
      includeContext: false,
    });
    expect(res.skills.map((s: any) => s.skillId)).toEqual(["skill-alpha"]);
    expect(res.skillDiagnostics).toHaveLength(4);
    expect(res.context).not.toContain("## Active Skills");
  });

  it("with includeSoul and includeContext, '## Active Skills' holds one line per shipped winner", async () => {
    reset();
    seedMixedAssignments();
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({
      agentId: "agent-a",
      includeSoul: true,
      includeContext: true,
    });
    expect(activeSkillsBlock(res.context).trim()).toBe(`## Active Skills\n- alpha (high priority, source: ${SOURCE})`);
    expect(res.sections.skills).toBe(res.skills.length);
  });

  it("a manifest entry carries name, skillId, scope, priority and source only — never the procedure", async () => {
    reset();
    seedAssignment({ id: "a", agentId: "agent-a", value: "alpha", source: SOURCE });
    seedSkillRow({
      id: "skill-alpha",
      agentId: "agent-a",
      name: "alpha",
      content: "PROCEDURE-BODY-MARKER",
      trigger: "TRIGGER-TEXT-MARKER",
    });
    seedAssignment({ id: "m", agentId: "agent-a", value: "missing" });
    for (const includeContext of [true, false]) {
      const res: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeContext });
      expect(res.skills).toHaveLength(1);
      expect(Object.keys(res.skills[0])).toEqual(["name", "skillId", "scope", "priority", "source"]);
      expect(res.skillDiagnostics).toHaveLength(1);
      // The skill row is the agent's own persistent memory, so its body can
      // ship in `memories`; the manifest, the diagnostics and the prose skills
      // block must not carry it.
      const manifest = JSON.stringify([res.skills, res.skillDiagnostics]) + activeSkillsBlock(res.context);
      expect(manifest).not.toContain("PROCEDURE-BODY-MARKER");
      expect(manifest).not.toContain("TRIGGER-TEXT-MARKER");
    }
  });

  it("a name resolves to the agent's own skill row only: a teammate's shared or private row with the name leaves it unresolved; two own rows are ambiguous", async () => {
    reset();
    seedAssignment({ id: "a1", agentId: "agent-a", value: "own-row" });
    seedAssignment({ id: "a2", agentId: "agent-a", value: "teammate-shared" });
    seedAssignment({ id: "a3", agentId: "agent-a", value: "teammate-private" });
    seedAssignment({ id: "a4", agentId: "agent-a", value: "two-own" });
    seedSkillRow({ id: "teammate-old", agentId: "agent-b", name: "own-row", createdAt: "2020-01-01T00:00:00.000Z" });
    seedSkillRow({ id: "own-new", agentId: "agent-a", name: "own-row", visibility: "private", createdAt: "2026-06-01T00:00:00.000Z" });
    seedSkillRow({ id: "shared-old", agentId: "agent-b", name: "teammate-shared", createdAt: "2020-01-01T00:00:00.000Z" });
    seedSkillRow({ id: "private-old", agentId: "agent-b", name: "teammate-private", visibility: "private", createdAt: "2020-01-01T00:00:00.000Z" });
    seedSkillRow({ id: "two-own-1", agentId: "agent-a", name: "two-own" });
    seedSkillRow({ id: "two-own-2", agentId: "agent-a", name: "two-own" });
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeSoul: false });
    expect(res.skills.map((s: any) => `${s.name}=${s.skillId}`)).toEqual(["own-row=own-new"]);
    const byName = Object.fromEntries(res.skillDiagnostics.map((d: any) => [d.name, d]));
    expect(byName["teammate-shared"].decision).toBe("unresolved");
    expect(byName["teammate-private"].decision).toBe("unresolved");
    expect(byName["two-own"].decision).toBe("ambiguous");
    expect(byName["two-own"].candidates).toEqual(["two-own-1", "two-own-2"]);
  });

  it("a failed skill-row read fails the bootstrap rather than reporting the names unresolved", async () => {
    reset();
    seedAssignment({ id: "a", agentId: "agent-a", value: "alpha" });
    seedSkillRow({ id: "skill-alpha", agentId: "agent-a", name: "alpha" });
    for (const mode of ["call", "iterate"] as const) {
      failSkillRowRead = mode;
      await expect(makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a" })).rejects.toThrow("skill row read failed");
    }
  });

  it("the manifest and diagnostics are charged to the shared budget and reported in skillsTokens / skillDiagnosticsTokens", async () => {
    // A long source makes the one manifest entry cost more than the short
    // permanent memory, so the budget decides which of the two ships.
    const LONG_SOURCE = `npm:@example/${"x".repeat(400)}@1.0.0`;
    const entry = { name: "alpha", skillId: "skill-alpha", scope: "own", priority: "standard", source: LONG_SOURCE };
    const entryCost = estimateTokens(JSON.stringify(entry));
    const seed = () => {
      reset();
      seedAssignment({ id: "a", agentId: "agent-a", value: "alpha", source: LONG_SOURCE });
      seedAssignment({ id: "m", agentId: "agent-a", value: "missing" });
      seedSkillRow({ id: "skill-alpha", agentId: "agent-a", name: "alpha" });
      memoryStore.set("mem-1", {
        id: "mem-1", agentId: "agent-a", content: "short", durability: "permanent",
        createdAt: "2026-01-01T00:00:00.000Z", archived: false,
      });
    };

    // Ample budget: everything ships, and the counters equal the same-estimator
    // sum over what shipped.
    seed();
    const full: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeContext: false, maxTokens: 4000 });
    expect(full.skills).toEqual([entry]);
    expect(full.skillsTokens).toBe(entryCost);
    expect(full.skillDiagnosticsTokens).toBe(
      full.skillDiagnostics.reduce((n: number, d: any) => n + estimateTokens(JSON.stringify(d)), 0),
    );
    expect(full.skillDiagnosticsTokens).toBeGreaterThan(0);
    expect(full.memories.map((m: any) => m.id)).toContain("mem-1");

    // Budget = exactly the manifest entry: it ships and leaves nothing for the
    // diagnostic or the memory.
    seed();
    const exact: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeContext: false, maxTokens: entryCost });
    expect(exact.skills).toEqual([entry]);
    expect(exact.skillDiagnostics).toEqual([]);
    expect(exact.skillDiagnosticsTruncated).toBe(1);
    expect(exact.memoriesIncluded).toBe(0);
    expect(exact.memories.map((m: any) => m.id)).not.toContain("mem-1");

    // One token short: the entry does not ship and is counted.
    seed();
    const short: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeContext: false, maxTokens: entryCost - 1 });
    expect(short.skills).toEqual([]);
    expect(short.skillsTruncated).toBe(1);
    expect(short.skillsTokens).toBe(0);
    expect(short.sections.skills).toBe(0);

    // Diagnostics draw from the same budget: with only an unresolved
    // assignment (long source) and the memory, a budget of exactly the
    // diagnostic's cost ships the diagnostic and leaves nothing for the memory.
    const seedDiagnosticOnly = () => {
      reset();
      seedAssignment({ id: "m", agentId: "agent-a", value: "missing", source: LONG_SOURCE });
      memoryStore.set("mem-1", {
        id: "mem-1", agentId: "agent-a", content: "short", durability: "permanent",
        createdAt: "2026-01-01T00:00:00.000Z", archived: false,
      });
    };
    seedDiagnosticOnly();
    const ample: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeContext: false, maxTokens: 4000 });
    expect(ample.skillDiagnostics).toHaveLength(1);
    expect(ample.memoriesIncluded).toBe(1);
    seedDiagnosticOnly();
    const diagExact: any = await makeBootstrap(agentCtx("agent-a")).post({
      agentId: "agent-a", includeContext: false, maxTokens: ample.skillDiagnosticsTokens,
    });
    expect(diagExact.skillDiagnostics).toHaveLength(1);
    expect(diagExact.memoriesIncluded).toBe(0);
    expect(diagExact.memoriesTruncated).toBe(1);
  });

  it("the payload passes the bootstrap contract, including the ledger identity with the skills terms", async () => {
    reset();
    seedMixedAssignments();
    const args = { includeContext: false };
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", ...args });
    const { TOOLS } = await import("../../resources/mcp-tools.ts");
    const { conform } = await import("../helpers/mcp-conformance.ts");
    expect(TOOLS.bootstrap.contract.invariants!.tokenDecomposition!.terms).toEqual(
      expect.arrayContaining(["skillsTokens", "skillDiagnosticsTokens"]),
    );
    conform("bootstrap", { ...res, flairVersion: "0.0.0-test" }, TOOLS.bootstrap.contract, { args });
  });
});

// flair#2141 S1 — org-scope assignments through MemoryBootstrap.post(). The
// pure rules are in test/unit/skill-manifest.test.ts.
describe("MemoryBootstrap.post() — org-scope skills (flair#2141 S1)", () => {
  function seedOrg() {
    seedSkillRow({ id: "org-skill", agentId: "agent-ops", name: "using-flair" });
    seedSkillRow({ id: "org-tied", agentId: "agent-ops", name: "tied" });
    orgSkillStore.push(
      { id: "o1", skillName: "using-flair", skillRef: "org-skill", priority: "standard" },
      { id: "o2", skillName: "tied", skillRef: "org-tied", priority: "high" },
      { id: "o3", skillName: "tied", skillRef: "org-tied", priority: "high" },
      { id: "o4", skillName: "dangling", skillRef: "no-such-row", priority: "standard" },
      { id: "o5", skillName: "opted", skillRef: "org-skill", priority: "standard" },
    );
    soulStore.set("opt", {
      id: "opt", agentId: "agent-a", key: "skill-assignment", value: "opted",
      metadata: JSON.stringify({ optOut: true }), originatorInstanceId: "inst-local",
    });
    instanceRows.push({ id: "inst-local", publicKey: "k", role: "hub", status: "active", createdAt: "2026-01-01T00:00:00.000Z" });
  }

  it("includeSoul:false returns the org winner with scope org; tied and unresolved org skills appear only in diagnostics, and an opted-out one in neither", async () => {
    reset();
    seedOrg();
    agentStore.set("agent-a", { id: "agent-a" });
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeSoul: false });
    expect(res.skills).toEqual([
      { name: "using-flair", skillId: "org-skill", scope: "org", priority: "standard", source: null },
    ]);
    expect(res.skillDiagnostics.map((d: any) => `${d.name}:${d.scope}:${d.decision}`)).toEqual([
      "dangling:org:unresolved",
      "tied:org:refused",
      "tied:org:refused",
    ]);
  });

  it("a human, a deactivated agent and a target with no Agent record get no org skills; the record is read again on the next call", async () => {
    reset();
    seedOrg();
    agentStore.set("agent-a", { id: "agent-a", kind: "agent", status: "active" });
    agentStore.set("human-h", { id: "human-h", kind: "human", status: "active" });
    const admin = makeBootstrap(agentCtx("admin-x", true));
    expect((await admin.post({ agentId: "agent-a", includeSoul: false })).skills.map((s: any) => s.name)).toEqual(["using-flair"]);
    agentStore.set("agent-a", { id: "agent-a", kind: "agent", status: "deactivated" });
    for (const target of ["agent-a", "human-h", "no-record"]) {
      const res: any = await admin.post({ agentId: target, includeSoul: false });
      expect(res.skills, target).toEqual([]);
      expect(res.skillDiagnostics, target).toEqual([]);
    }
  });

  it("when this instance's id cannot be read, an unstamped opt-out does not apply and the org skill stays", async () => {
    reset();
    seedOrg();
    delete soulStore.get("opt").originatorInstanceId;
    agentStore.set("agent-a", { id: "agent-a" });
    failInstanceRead = true;
    const res: any = await makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeSoul: false });
    expect(res.skills.map((s: any) => s.name)).toEqual(["opted", "using-flair"]);
  });

  it("a failed org-assignment read fails the bootstrap rather than reporting no org skills", async () => {
    reset();
    seedOrg();
    agentStore.set("agent-a", { id: "agent-a" });
    failOrgRead = true;
    await expect(makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a" })).rejects.toThrow("org assignment read failed");
  });
});

describe("MemoryBootstrap.post() directory hint", () => {
  for (const roster of [true, false]) {
    for (const includeContext of [true, false]) {
      for (const includeSoul of [true, false]) {
        it(`ships the hint with roster=${roster}, context=${includeContext}, soul=${includeSoul}`, async () => {
          reset();
          soulStore.set("role", { agentId: "reader", key: "role", value: "reviewer" });
          const previousSearch = databasesMock.flair.Agent.search;
          databasesMock.flair.Agent.search = () => (async function* () {
            yield { id: "reader", kind: "agent", status: "active" };
            if (roster) yield { id: "teammate", kind: "agent", status: "active" };
          })();
          try {
            const body: any = await makeBootstrap(agentCtx("reader")).post({ includeContext, includeSoul });
            expect(body.directoryHint).toBe("Need a teammate? Call the `team_directory` tool (MCP) or `GET /TeamDirectory` for this office's active agents with published tps-mail addresses.");
            expect(body.sections.team).toBe(roster ? 1 : 0);
            expect(body.context.includes("## Team")).toBe(roster && includeContext);
            if (roster && includeContext) expect(body.context).toContain(body.directoryHint);
            expect(body.soul.role).toBe(includeSoul ? "reviewer" : undefined);
          } finally {
            databasesMock.flair.Agent.search = previousSearch;
          }
        });
      }
    }
  }
});

describe("org skillRef to a later physical version", () => {
  it("follows root -> s1 -> s2 and still checks the current head's read scope", async () => {
    reset();
    agentStore.set("agent-a", { id: "agent-a" });
    seedSkillRow({ id: "root", agentId: "agent-ops", name: "using-flair" });
    seedSkillRow({ id: "s1", agentId: "agent-ops", name: "using-flair" });
    Object.assign(memoryStore.get("root"), { skillSubjectId: "root", validTo: "2020-01-01T00:00:00.000Z" });
    Object.assign(memoryStore.get("s1"), { skillSubjectId: "root" });
    orgSkillStore.push({ skillName: "using-flair", skillRef: "s1", priority: "standard" });
    const bootstrap = () => makeBootstrap(agentCtx("agent-a")).post({ agentId: "agent-a", includeSoul: false });
    expect((await bootstrap() as any).skills.map((s: any) => s.skillId)).toEqual(["s1"]);
    memoryStore.get("s1").validTo = "2020-01-01T00:00:00.000Z";
    seedSkillRow({ id: "s2", agentId: "agent-ops", name: "using-flair" });
    Object.assign(memoryStore.get("s2"), { skillSubjectId: "root", supersedes: "s1" });
    expect((await bootstrap() as any).skills.map((s: any) => s.skillId)).toEqual(["s2"]);
    memoryStore.get("s2").visibility = "private";
    const denied: any = await bootstrap();
    expect(denied.skills).toEqual([]);
    expect(denied.skillDiagnostics.map((d: any) => d.decision)).toEqual(["unresolved"]);
  });
});

describe("formatMemory bytes", () => {
  it("an unsourced item with no createdAt or supersedes keeps trailing content whitespace", () => {
    // Literal copied from origin/main formatMemory output for this input.
    expect(formatMemory({ content: "body  \n\t " })).toBe("\u{1F4DD} body  \n\t ");
  });

  it("a sourced item appends one space and the citation", () => {
    const hostSource = { v: 1, host: "openclaw", kind: "run", id: "run-123456789abc" };
    expect(formatMemory({ content: "body", hostSource })).toBe("\u{1F4DD} body [via openclaw/run run-1234 (unverified)]");
  });
});

// flair#2448 item 2 — bootstrap's `?? m` fallback. The gated pointer join maps
// each input row through the pointer projection (it does not drop rows), so the
// reachable trigger for the fallback is a caller the join does not run for:
// pointerRenders() then returns an empty map and the lookup is undefined. This
// drives the REAL BootstrapMemories.post() for such a caller and asserts the
// memory still renders, uncited, byte-identical to the unsourced format
// (formatMemory with no hostSource).
describe("flair#2448 — bootstrap renders a memory the pointer join yields no row for, uncited", () => {
  it("post() renders the row as read (`?? m`) when the join does not run", async () => {
    reset();
    const createdAt = new Date().toISOString();
    const day = createdAt.slice(0, 10);
    memoryStore.set("m-fallback", {
      id: "m-fallback",
      agentId: "agent-fb",
      content: "FALLBACK-VALUE-MEMORY",
      durability: "standard",
      createdAt,
    });
    // An admin/operator context is a caller the gated join does not run for
    // (MemoryBootstrap: `hostSourceReader = authenticatedAgent && !callerIsAdmin
    // ? authenticatedAgent : undefined`); pointerRenders() then returns an empty
    // map, so the lookup falls through to `?? m`.
    const b = makeBootstrap(agentCtx("agent-fb", true));
    const res: any = await b.post({ agentId: "agent-fb", includeSoul: false });
    const line = String(res.context ?? "")
      .split("\n")
      .find((l) => l.includes("FALLBACK-VALUE-MEMORY")) ?? "";
    expect(line, "the memory the join yields no row for still renders").not.toBe("");
    // Byte-for-byte the unsourced format: no citation appended.
    expect(line).toBe(`\u{1F4DD} FALLBACK-VALUE-MEMORY (${day})`);
  });

  it("the `?? m` fallback value formats to the unsourced bytes (real formatMemory)", () => {
    expect(formatMemory({ content: "FALLBACK-VALUE-MEMORY", durability: "standard", createdAt: "2026-01-01T00:00:00.000Z" })).toBe(
      "\u{1F4DD} FALLBACK-VALUE-MEMORY (2026-01-01)",
    );
  });
});

// flair#2448 item 3 (decision) — the structured MCP bootstrap containers
// (`leanMemory`) and the admin bootstrap carry NO host-source pointer. The
// pointer is a citation aid for the agent-facing RENDERED bootstrap. This
// pins that shape through the REAL BootstrapMemories.post(): a sourced memory
// whose pointer the caller may see cites in the prose line, while its structured
// `memories` container entry omits `hostSource`/`hostSourceScope`/
// `hostSourceVisibility` — so a future change that put the pointer on the
// container fails here rather than passing as a silent shape change.
const SOURCED_CANONICAL = JSON.stringify({ v: 1, host: "openclaw", kind: "run", id: "run-123456789abc" });

describe("flair#2448 — structured bootstrap containers carry no host-source pointer", () => {
  const seedSourced = (createdAt: string) => {
    memoryStore.set("m-src", {
      id: "m-src",
      agentId: "agent-a",
      content: "SOURCED-CONTAINER-MEMORY",
      durability: "standard",
      createdAt,
      instanceToken: "tok-1",
    });
    pointerStore.set("m-src", {
      memoryId: "m-src",
      hostSource: SOURCED_CANONICAL,
      scopeAtWrite: null, // author-only
      authorId: "agent-a",
      memoryInstanceToken: "tok-1",
      receivedAt: createdAt,
    });
  };

  it("a non-admin owner's sourced memory cites in prose but its container entry omits the pointer", async () => {
    reset();
    const createdAt = new Date().toISOString();
    seedSourced(createdAt);
    const b = makeBootstrap(agentCtx("agent-a", false));
    const res: any = await b.post({ agentId: "agent-a", includeSoul: false });
    const line = String(res.context ?? "")
      .split("\n")
      .find((l) => l.includes("SOURCED-CONTAINER-MEMORY")) ?? "";
    expect(line, "the rendered prose cites the pointer the caller may see").toContain("[via openclaw/run");
    const struct = ((res.memories as any[]) ?? []).find((m) => m.id === "m-src");
    expect(struct, "the sourced memory is in the structured container").toBeDefined();
    expect(struct, "the container omits hostSource").not.toHaveProperty("hostSource");
    expect(struct, "the container omits hostSourceScope").not.toHaveProperty("hostSourceScope");
    expect(struct, "the container omits hostSourceVisibility").not.toHaveProperty("hostSourceVisibility");
  });

  it("the admin bootstrap's container entry omits the pointer as well", async () => {
    reset();
    const createdAt = new Date().toISOString();
    seedSourced(createdAt);
    const b = makeBootstrap(agentCtx("agent-a", true));
    const res: any = await b.post({ agentId: "agent-a", includeSoul: false });
    const struct = ((res.memories as any[]) ?? []).find((m) => m.id === "m-src");
    expect(struct, "the sourced memory is in the structured container").toBeDefined();
    expect(struct, "the admin container omits hostSource").not.toHaveProperty("hostSource");
    expect(struct, "the admin container omits hostSourceScope").not.toHaveProperty("hostSourceScope");
    expect(struct, "the admin container omits hostSourceVisibility").not.toHaveProperty("hostSourceVisibility");
  });
});

// flair#3664 — `ownMemoryFilter`. The fixture has, for every section that can hold
// one of the caller's own rows, a row that the filter admits and one that it leaves
// out (id `out-…`, content with LEFT-OUT).
describe("MemoryBootstrap.post() — ownMemoryFilter (flair#3664)", () => {
  const ME = "agent-a";
  const FILTER = { v: 1, sources: ["chan:one"], unlabelled: "shared" };
  const TASK = "investigate the thing";
  const RECENT = "2026-06-01T09:00:00.000Z";

  beforeEach(() => {
    reset();
    shapedReads = true;
    setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
  });
  afterEach(() => {
    shapedReads = false;
    setSystemTime();
  });

  function seedMemory(id: string, fields: Record<string, unknown>) {
    const leftOut = id.startsWith("out-");
    memoryStore.set(id, {
      id, agentId: ME, content: `${leftOut ? "LEFT-OUT" : "kept"} note ${id} about the thing`, durability: "standard",
      visibility: "private", source: leftOut ? "dm:two" : "chan:one", createdAt: OLD_DATE, archived: false,
      embedding: FAKE_EMBEDDING, embeddingModel: "mock-embedding-model", ...fields,
    });
  }

  function seedFixture() {
    const skill = (name: string, fields = {}) => ({
      tags: ["skill"], metadata: JSON.stringify({ name }), durability: "persistent", visibility: "shared", ...fields,
    });
    agentStore.set(ME, { id: ME });
    soulStore.set(`${ME}:role`, { id: `${ME}:role`, agentId: ME, key: "role", value: "Release engineer" });
    relationshipRows.push({ agentId: ME, subject: "topic", predicate: "part_of", object: "project", confidence: 1 });
    orgEventStore.push({
      id: "event-1", authorId: "agent-b", kind: "a2a.message", summary: "handoff", createdAt: RECENT, targetIds: [ME],
    });
    seedMemory("out-permanent", { durability: "permanent", supersedes: "in-replaced-permanent" });
    seedMemory("in-replaced-permanent", { durability: "permanent" });
    seedMemory("in-permanent", { durability: "permanent" });
    seedMemory("out-recent", { createdAt: "2026-06-01T11:00:00.000Z", supersedes: "in-replaced" });
    seedMemory("in-replaced", { createdAt: RECENT });
    seedMemory("in-recent", { createdAt: RECENT });
    seedMemory("out-unlabelled-private", { createdAt: RECENT, source: undefined });
    seedMemory("out-unlabelled-unset", { createdAt: RECENT, source: undefined, visibility: undefined });
    seedMemory("in-unlabelled", { createdAt: RECENT, source: undefined, visibility: "shared" });
    seedMemory("out-predicted", { subject: "topic" });
    seedMemory("in-predicted", { subject: "topic" });
    seedMemory("out-relevant", {});
    seedMemory("in-relevant", {});
    seedMemory("in-relevant-unlabelled", { source: undefined, visibility: "shared" });
    seedMemory("mate-same", { agentId: "agent-b", visibility: "shared" });
    seedMemory("mate-other", { agentId: "agent-b", visibility: "shared", source: "dm:two" });
    seedMemory("mate-unlabelled", { agentId: "agent-b", visibility: undefined, source: undefined });

    // Name-only assignments: "alpha" has an admitted and a left-out row, "beta" only a left-out one,
    // "epsilon" an admitted one without a source.
    for (const name of ["alpha", "beta", "epsilon"]) seedAssignment({ id: `s-${name}`, agentId: ME, value: name });
    seedMemory("in-epsilon", skill("epsilon", { source: undefined }));
    seedMemory("in-alpha", skill("alpha"));
    seedMemory("out-alpha", skill("alpha"));
    seedMemory("out-beta", skill("beta"));
    // Org assignments. "gamma" names a left-out row that shares its subject with a teammate's shared row;
    // "delta" names a subject that a teammate's shared row and a left-out row carry; "zeta" names a
    // teammate's private row, which the read scope refuses; "theta" names a closed version, whose
    // subject leads to the current one.
    seedMemory("out-gamma", skill("gamma", { skillSubjectId: "subject-g" }));
    seedMemory("mate-gamma", skill("gamma", { agentId: "agent-b", skillSubjectId: "subject-g" }));
    seedMemory("mate-delta", skill("delta", { agentId: "agent-b", skillSubjectId: "subject-d" }));
    seedMemory("out-delta", skill("delta", { skillSubjectId: "subject-d" }));
    seedMemory("mate-zeta", skill("zeta", { agentId: "agent-b", visibility: "private" }));
    seedMemory("in-theta-closed", skill("theta", { skillSubjectId: "subject-t", validTo: OLD_DATE }));
    seedMemory("in-theta", skill("theta", { skillSubjectId: "subject-t", supersedes: "in-theta-closed" }));
    orgSkillStore.push(
      { skillName: "gamma", skillRef: "out-gamma", priority: "standard" },
      { skillName: "delta", skillRef: "subject-d", priority: "standard" },
      { skillName: "zeta", skillRef: "mate-zeta", priority: "standard" },
      { skillName: "theta", skillRef: "in-theta-closed", priority: "standard" },
    );
  }

  const run = (body: Record<string, unknown>, ctx = agentCtx(ME)): Promise<any> =>
    makeBootstrap(ctx).post({ agentId: ME, currentTask: TASK, subjects: ["topic"], includeTrust: true, ...body });

  const ADMIN = agentCtx("admin-x", true);

  // The response of a fresh store.
  function respond(body: Record<string, unknown>, ctx = agentCtx(ME), prepare: () => void = () => {}): Promise<any> {
    reset();
    shapedReads = true;
    seedFixture();
    prepare();
    return run(body, ctx);
  }

  // Prose and trust on and off, with budgets that admit all, some and few rows.
  const VARIANTS = [20_000, 1_200, 500, 250].flatMap((maxTokens) =>
    [true, false].flatMap((includeContext) => [true, false].map((includeTrust) => ({ maxTokens, includeContext, includeTrust }))));

  it("without the filter, a left-out row is in every own-memory section", async () => {
    seedFixture();
    const res = await run({ maxTokens: 20_000 });
    const sectionsOf = [...res.memories, ...res.predicted].filter((m: any) => m.id.startsWith("out-")).map((m: any) => m.section);
    expect([...new Set(sectionsOf)].sort()).toEqual(["permanent", "predicted", "recent", "relevant"]);
    // The stored `source` and `visibility` are not part of a returned own memory.
    expect(Object.keys(res.memories[0])).toEqual(["id", "content", "durability", "createdAt", "updatedAt", "agentId", "subject", "section"]);
    expect(res.trust.some((t: any) => t.id.startsWith("out-"))).toBe(true);
    expect(res.skills.map((s: any) => `${s.name}:${s.skillId}`)).toEqual(["beta:out-beta", "epsilon:in-epsilon", "gamma:out-gamma", "theta:in-theta"]);
    expect(res.skillDiagnostics.map((d: any) => `${d.name}:${d.candidates}`)).toEqual([
      "alpha:in-alpha,out-alpha", "delta:mate-delta,out-delta", "zeta:undefined",
    ]);
    expect(res.context).toContain("LEFT-OUT");
    expect(res).not.toHaveProperty("ownMemoryFilter");
  });

  it("a filter that every row passes gives the response without a filter, plus the filter and its tokens", async () => {
    const ownMemoryFilter = { v: 1, sources: ["chan:one", "dm:two"], unlabelled: "shared" };
    // Without the unlabelled rows whose visibility is private or absent, every own row passes.
    const prepare = () => { for (const id of ["out-unlabelled-private", "out-unlabelled-unset"]) memoryStore.delete(id); };
    for (const ctx of [agentCtx(ME), ADMIN]) {
      const withoutEstimates = ({ scaffoldTokens, tokenEstimate, ...rest }: any) => rest;
      const plain = await respond({ maxTokens: 20_000 }, ctx, prepare);
      expect(plain.sections).toMatchObject({ soul: 1, relationships: 1, events: 1, teammate: 5, skills: 4 });
      expect(plain.trust.length).toBeGreaterThan(5);
      const { ownMemoryFilter: applied, ...rest } = await respond({ maxTokens: 20_000, ownMemoryFilter }, ctx, prepare);
      expect(applied).toEqual(ownMemoryFilter);
      expect(JSON.stringify(withoutEstimates(rest))).toBe(JSON.stringify(withoutEstimates(plain)));
      const filterTokens = JSON.stringify({ ownMemoryFilter }).length / 4;
      for (const estimate of ["scaffoldTokens", "tokenEstimate"]) {
        expect(Math.abs(rest[estimate] - plain[estimate] - filterTokens), estimate).toBeLessThanOrEqual(1);
      }
    }
  });

  it("with the filter, the response equals the one in which the left-out rows do not exist", async () => {
    const deleteLeftOut = () => { for (const id of [...memoryStore.keys()]) if (id.startsWith("out-")) memoryStore.delete(id); };
    for (const [ctx, agentId] of [[agentCtx(ME), ME], [agentCtx(ME), undefined], [ADMIN, ME]] as const) {
      for (const variant of VARIANTS) {
        const body = { ...variant, agentId, abstain: true, ownMemoryFilter: FILTER };
        const filtered = await respond(body, ctx);
        const absent = await respond(body, ctx, deleteLeftOut);
        const label = JSON.stringify([ctx, agentId, variant]);
        expect(JSON.stringify(filtered), label).toBe(JSON.stringify(absent));
        expect(JSON.stringify(filtered), label).not.toContain("LEFT-OUT");
        expect(JSON.stringify(filtered), label).not.toContain("out-");
        expect(filtered.ownMemoryFilter, label).toEqual(FILTER);
      }
    }
  });

  for (const includeTrust of [true, false]) {
    it(`with the filter and includeTrust ${includeTrust}, the admitted own rows and all readable teammate rows are used`, async () => {
      seedFixture();
      const res = await run({ maxTokens: 20_000, includeTrust, ownMemoryFilter: FILTER });
      const own = [...res.memories, ...res.predicted].map((m: any) => `${m.section}:${m.id}`).sort();
      expect(own).toEqual([
        "permanent:in-permanent", "permanent:in-replaced-permanent", "predicted:in-predicted", "recent:in-recent", "recent:in-replaced",
        "recent:in-unlabelled", "relevant:in-alpha", "relevant:in-epsilon", "relevant:in-relevant", "relevant:in-relevant-unlabelled",
        "relevant:in-theta",
      ]);
      expect(res.memoriesAvailable).toBe(own.length);
      expect(res.teammateFindings.map((m: any) => m.id).sort()).toEqual([
        "mate-delta", "mate-gamma", "mate-other", "mate-same", "mate-unlabelled",
      ]);
      expect(res.skills.map((s: any) => `${s.name}:${s.skillId}`)).toEqual(["alpha:in-alpha", "delta:mate-delta", "epsilon:in-epsilon", "theta:in-theta"]);
      expect(res.skillDiagnostics.map((d: any) => `${d.name}:${d.decision}`)).toEqual(["beta:unresolved", "gamma:unresolved", "zeta:unresolved"]);
    });
  }

  it("left-out rows take no place in the 500 rows read for recent and predicted", async () => {
    const day = (i: number) => new Date(Date.UTC(2021, 0, 1) - i * 86_400_000).toISOString();
    for (let i = 500; i >= 0; i--) seedMemory(`in-${i}`, { subject: i < 499 ? "other" : "topic", createdAt: day(i) });
    // The 500th row is in the window and the 501st is not.
    expect((await run({ currentTask: undefined })).predicted.map((m: any) => m.id)).toEqual(["in-499"]);
    for (let i = 0; i < 500; i++) seedMemory(`out-${i}`, { subject: "topic", createdAt: RECENT });
    const res = await run({ currentTask: undefined, ownMemoryFilter: FILTER });
    expect(res.predicted.map((m: any) => m.id)).toEqual(["in-499"]);
  });

  it("the sources and `unlabelled` name exactly the own rows that are used", async () => {
    for (const [sources, unlabelled, used] of [
      [["chan:one", "dm:two"], "none", ["one", "two"]],
      [["chan:one", "dm:two"], "shared", ["one", "two", "unlabelled-shared", "unlabelled-team"]],
      [[" Ch:One "], "none", ["exact"]],
      [[], "none", []],
      [[], "shared", ["unlabelled-shared", "unlabelled-team"]],
    ] as const) {
      const ownMemoryFilter = { v: 1, sources, unlabelled };
      reset();
      shapedReads = true;
      seedMemory("one", { source: "chan:one" });
      seedMemory("two", { source: "dm:two" });
      seedMemory("longer", { source: "chan:one:thread" });
      seedMemory("trailing-space", { source: "chan:one " });
      for (const [id, source] of [["exact", " Ch:One "], ["trimmed", "Ch:One"], ["lower-case", " ch:one "]]) seedMemory(id, { source });
      for (const [name, visibility] of Object.entries({ shared: "shared", team: "team", empty: "", private: "private", absent: undefined })) {
        seedMemory(`unlabelled-${name}`, { source: undefined, visibility });
      }
      const res = await run({ ownMemoryFilter });
      expect(res.memories.map((m: any) => m.id).sort(), JSON.stringify(ownMemoryFilter)).toEqual([...used]);
      expect(res.memoriesAvailable).toBe(used.length);
      expect(res.ownMemoryFilter).toEqual(ownMemoryFilter);
    }
  });

  // The kept row is farther from the task than every left-out row and has no word of it, or it has one
  // word of it and no vector.
  const FAR = { content: "kept", embedding: [1, 1, ...Array(126).fill(0)] };
  const ONE_WORD = { content: `kept ${"other ".repeat(40)}thing`, embedding: undefined, embeddingModel: undefined };
  for (const [mode, by, fields] of [
    ["hybrid", "vector", FAR], ["vector-only", "vector", FAR], ["hybrid", "word", ONE_WORD], ["bm25-only", "word", ONE_WORD],
  ] as const) {
    it(`left-out rows take no place in the ${mode} candidates when the kept row is found by ${by}`, async () => {
      const previousMode = process.env.FLAIR_RETRIEVAL_MODE;
      process.env.FLAIR_RETRIEVAL_MODE = mode;
      try {
        for (let i = 0; i < 120; i++) seedMemory(`out-${i}`, {});
        seedMemory("in-kept", fields);
        const res = await run({ ownMemoryFilter: FILTER });
        expect(res.memories.map((m: any) => `${m.section}:${m.id}`)).toEqual(["relevant:in-kept"]);
      } finally {
        if (previousMode === undefined) delete process.env.FLAIR_RETRIEVAL_MODE;
        else process.env.FLAIR_RETRIEVAL_MODE = previousMode;
      }
    });
  }

  it("Harper gets the predicate with both limited Memory queries, and none without the filter", async () => {
    const limited = async (body: Record<string, unknown>) => {
      await respond(body);
      return memoryQueries.filter((q) => "limit" in q || "vectorFilter" in q)
        .map((q) => `${q.sort?.attribute} ${q.limit} ${typeof q.vectorFilter}`);
    };
    expect(await limited({})).toEqual(["createdAt 500 undefined", "embedding 100 undefined"]);
    expect(await limited({ ownMemoryFilter: FILTER })).toEqual(["createdAt 500 function", "embedding 100 function"]);
  });

  it("the response carries the normalized filter, not the request's object", async () => {
    const res = await run({ ownMemoryFilter: { unlabelled: "none", sources: ["b", "a"], v: 1 } });
    expect(JSON.stringify(res.ownMemoryFilter)).toBe('{"v":1,"sources":["b","a"],"unlabelled":"none"}');
  });

  it("a malformed filter is refused with 400 before any read, and after the agent check", async () => {
    const previousSearch = databasesMock.flair.Soul.search;
    databasesMock.flair.Soul.search = () => { throw new Error("read"); };
    try {
      for (const malformed of [null, [], "chan:one", {}, { ...FILTER, extra: true }, { ...FILTER, sources: [""] }]) {
        const res: Response = await run({ ownMemoryFilter: malformed });
        expect(res.status, JSON.stringify(malformed)).toBe(400);
        expect(res.headers.get("Content-Type")).toBe("application/json");
        expect((await res.json()).error).toStartWith("ownMemoryFilter");
        expect((await run({ agentId: "agent-b", ownMemoryFilter: malformed })).status).toBe(403);
      }
      await expect(run({ ownMemoryFilter: FILTER })).rejects.toThrow("read");
    } finally {
      databasesMock.flair.Soul.search = previousSearch;
    }
  });

  it("with the filter, an administrator's agentId that is not a nonempty string is refused with 400", async () => {
    for (const agentId of [7, [ME], {}, true, "", null, undefined]) {
      const res: Response = await run({ agentId, ownMemoryFilter: FILTER }, ADMIN);
      expect(res.status, JSON.stringify(agentId)).toBe(400);
      expect((await res.json()).error).toContain("agentId");
    }
    expect(await run({ agentId: 7 }, ADMIN)).toMatchObject({ agentId: 7 });
  });
});
