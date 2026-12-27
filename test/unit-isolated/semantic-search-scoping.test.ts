/**
 * semantic-search-scoping.test.ts — unit coverage for
 * resources/SemanticSearch.ts's read-scoping.
 *
 * The original grant-gated read model (superseded by within-org-read-open,
 * see resources/memory-read-scope.ts's module doc): SemanticSearch used to
 * have its OWN inline grant-resolution loop PLUS a `visibility === "office"`
 * global OR-clause: ANY authenticated agent could read ANY other agent's
 * memory once it happened to carry `visibility: "office"` — no grant
 * required at all (the office-visibility read leak, an unintentional LEAK).
 * Both are gone; SemanticSearch now
 * resolves its scope through the ONE centralized helper
 * (resources/memory-read-scope.ts resolveReadScope()), the same one
 * Memory.search()/Memory.get() use — which now DELIBERATELY grants that same
 * "any non-private record, any agent" read, org-wide, as an intentional
 * design decision (Kern-approved), not a leak. Only `visibility: "private"`
 * remains owner-only.
 *
 * These tests exercise the SHIPPED SemanticSearch.post() directly against a
 * mocked harper, using the "no embedding, no q" keyword-fallback
 * path (resources/SemanticSearch.ts's final `else` branch) so the scoping
 * conditions[] alone determine what comes back — no embeddings-provider
 * dependency, deterministic. Same in-memory-store mocking technique as
 * test/unit/memory-integrity.test.ts; this file owns SemanticSearch.ts's
 * mock+import exclusively (no other test/unit/ file imports it), avoiding the
 * class-capture collision documented there.
 */
import { describe, it, expect, mock } from "bun:test";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;
delete (process.env as any).FLAIR_HYBRID_RETRIEVAL;

// Most of this file's tests set neither `q` nor `queryEmbedding`, so
// SemanticSearch.ts never actually calls getEmbedding/getMode for them — but
// `bun test test/unit` runs every file in one process, and another file's
// `mock.module` for this same specifier can win the module cache race. Mock
// it explicitly here too (a superset of SemanticSearch.ts's named imports)
// so this file never depends on another file's mock being complete. The
// flair#623 default-scoring tests below DO pass `q`, so this mock also
// records the inputType each call receives (flair#504 Phase 2) — pinning
// that SemanticSearch.ts's query-embed call site passes 'query', never
// 'document' (see embeddings-provider-input-type.test.ts for the value-
// forwarding logic itself).
let embedInputTypeCalls: (string | undefined)[] = [];
mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async (_text: string, inputType?: string) => {
    embedInputTypeCalls.push(inputType);
    return null;
  },
  getMode: () => "none",
  // embedding-space-guard slice 1: SemanticSearch imports the guard, which
  // imports getModelId + EMBEDDING_ENGINE — keep this mock a superset.
  getModelId: () => "mock-embedding-model",
  EMBEDDING_ENGINE: "gguf",
}));

// ─── In-memory Harper Memory / MemoryGrant mock (search-only; SemanticSearch
// never post()/put()s Memory directly, only patches retrievalCount via
// patchRecord — a fire-and-forget best-effort call we don't need to assert) ──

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

// Initialized at module scope (not left undefined for reset()): the
// embedding-space guard's boot pre-warm scans `databases.flair.Memory` before
// the first test runs (flair#2530 — an unknown verdict now fails closed), and an
// undefined `memoryStore` would make that scan throw and leave the recall leg
// keyword-only. A fresh empty store is vacuously uniform under the stamp check.
let memoryStore: Map<string, any> = new Map();
let pointerStore: Map<string, any>;
let memoryGrants: any[];
let memoryQueries: any[] = [];

function memorySearchGen(query: any) {
  memoryQueries.push(query);
  const conditions = Array.isArray(query) ? query : Array.isArray(query?.conditions) ? query.conditions : [];
  let records = Array.from(memoryStore.values());
  for (const cond of conditions) records = records.filter((r) => matchesCondition(r, cond));
  async function* gen() {
    for (const r of records) yield r;
  }
  return gen();
}

const databasesMock = {
  flair: {
    Memory: {
      search: (query: any) => memorySearchGen(query),
      get: async (id: any) => memoryStore.get(typeof id === "string" ? id : id?.id) ?? null,
      put: async (content: any) => { memoryStore.set(content.id, { ...content }); return { ...content }; },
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
    Agent: { get: async () => null, search: async () => [] },
    MemoryHostSource: {
      // flair#1940 A1' item 4 (j1): the semantic-search gated join reads the
      // pointer row by memoryId (batched). Mirror the MemoryHostSource table.
      search: (query: any) => {
        const conds = Array.isArray(query?.conditions) ? query.conditions : [];
        const op = query?.operator || "and";
        let rows = Array.from(pointerStore.values());
        if (conds.length > 0) {
          rows = rows.filter((r) => {
            const rs = conds.map((c: any) => matchesCondition(r, c));
            return op === "or" ? rs.some(Boolean) : rs.every(Boolean);
          });
        }
        async function* gen() { for (const r of rows) yield r; }
        return gen();
      },
    },
  },
};

class ResourceBase {}

mock.module("harper", () => ({ databases: databasesMock, Resource: ResourceBase }));

const { SemanticSearch } = await import("../../resources/SemanticSearch.ts");

function makeSearch(ctxRequest: any) {
  const r: any = new (SemanticSearch as any)();
  r.getContext = () => ({ request: ctxRequest });
  return r;
}
const agentCtx = (agentId: string, isAdmin = false) => ({ tpsAgent: agentId, tpsAgentIsAdmin: isAdmin });
const anonCtx = () => ({ tpsAnonymous: true });

function reset() {
  memoryStore = new Map();
  pointerStore = new Map();
  memoryGrants = [];
  memoryQueries = [];
  embedInputTypeCalls = [];
}

describe("SemanticSearch.post() — centralized read-scoping", () => {
  it("anonymous is denied (401)", async () => {
    reset();
    const s = makeSearch(anonCtx());
    const res = await s.post({});
    expect(res instanceof Response).toBe(true);
    expect((res as Response).status).toBe(401);
  });

  it("sees its own records PLUS every other agent's non-private records — no grant required", async () => {
    reset();
    memoryStore.set("m1", { id: "m1", agentId: "agent-1", content: "mine", visibility: "private" });
    memoryStore.set("m2", { id: "m2", agentId: "agent-other", content: "not mine, but org-open", visibility: "shared" });
    memoryStore.set("m3", { id: "m3", agentId: "agent-other", content: "not mine, private", visibility: "private" });
    const s = makeSearch(agentCtx("agent-1"));
    const res: any = await s.post({});
    const ids = res.results.map((r: any) => r.id).sort();
    // m1 (own, private is irrelevant for the owner) and m2 (another agent's
    // shared record — org-open, no grant needed) both surface; m3 (another
    // agent's PRIVATE record) is the only one excluded.
    expect(ids).toEqual(["m1", "m2"]);
  });

  it("within-org-read-open (was: office-OR leak closed): an UNGRANTED owner's SHARED memory IS now returned — this is the intended, documented broadening, not a leak", async () => {
    reset();
    memoryStore.set("shared-no-grant", { id: "shared-no-grant", agentId: "agent-owner", content: "shared, no grant held, still org-open", visibility: "shared" });
    const s = makeSearch(agentCtx("agent-stranger"));
    const res: any = await s.post({});
    expect(res.results.map((r: any) => r.id)).toContain("shared-no-grant");
  });

  it("private-exclusion still holds without a grant: a stranger never sees another agent's PRIVATE memory", async () => {
    reset();
    memoryStore.set("private-no-grant", { id: "private-no-grant", agentId: "agent-owner", content: "private, no grant held", visibility: "private" });
    const s = makeSearch(agentCtx("agent-stranger"));
    const res: any = await s.post({});
    expect(res.results.map((r: any) => r.id)).not.toContain("private-no-grant");
  });

  it("any reader sees the owner's SHARED memory, never the owner's PRIVATE one — no grant held at all", async () => {
    reset();
    memoryStore.set("shared-1", { id: "shared-1", agentId: "agent-owner", content: "shared finding", visibility: "shared" });
    memoryStore.set("private-1", { id: "private-1", agentId: "agent-owner", content: "private note", visibility: "private" });
    // Deliberately no MemoryGrant pushed — proving the grant isn't what
    // makes shared-1 visible.

    const s = makeSearch(agentCtx("agent-grantee"));
    const res: any = await s.post({});
    const ids = res.results.map((r: any) => r.id).sort();
    expect(ids).toEqual(["shared-1"]);
    expect(ids).not.toContain("private-1");
  });

  it("migration invariant: any reader sees a NO-visibility-field owner record (absent reads as non-private) — no grant held at all", async () => {
    reset();
    memoryStore.set("legacy-1", { id: "legacy-1", agentId: "agent-owner", content: "pre-migration finding" }); // no visibility field
    // Deliberately no MemoryGrant pushed.

    const s = makeSearch(agentCtx("agent-grantee"));
    const res: any = await s.post({});
    expect(res.results.map((r: any) => r.id)).toEqual(["legacy-1"]);
  });

  it("the owner always sees its own private memory via this endpoint too", async () => {
    reset();
    memoryStore.set("mine-private", { id: "mine-private", agentId: "agent-1", content: "my private note", visibility: "private" });
    const s = makeSearch(agentCtx("agent-1"));
    const res: any = await s.post({});
    expect(res.results.map((r: any) => r.id)).toEqual(["mine-private"]);
  });

  it("admin (no bodyAgentId) is unfiltered — sees everything regardless of visibility/grant", async () => {
    reset();
    memoryStore.set("a", { id: "a", agentId: "agent-x", visibility: "private" });
    memoryStore.set("b", { id: "b", agentId: "agent-y", visibility: "shared" });
    const s = makeSearch(agentCtx("agent-admin", true));
    const res: any = await s.post({});
    const ids = res.results.map((r: any) => r.id).sort();
    expect(ids).toEqual(["a", "b"]);
  });

  // ─── flair#1940 A1' item 4 (j1): the gated join on the SemanticSearch surface ──
  it("(j1) DEFAULT selection returns the author's own pointer, and 'withheld' to a non-author on a shared record", async () => {
    reset();
    // A SHARED record the non-author CAN read, whose pointer is author-only
    // (scopeAtWrite null). DEFAULT_SELECT omits `provenance`, so a
    // provenance-based join would fail here — the pointer row's authorId is
    // what decides.
    memoryStore.set("m-shared", { id: "m-shared", agentId: "agent-a", content: "alpha", visibility: "shared", instanceToken: "tok-j1" });
    pointerStore.set("m-shared", {
      memoryId: "m-shared",
      hostSource: JSON.stringify({ v: 1, host: "openclaw", kind: "run", id: "run-aaaaaaaa" }),
      scopeAtWrite: null,
      authorId: "agent-a",
      memoryInstanceToken: "tok-j1",
    });

    const asAuthor: any = await makeSearch(agentCtx("agent-a")).post({ limit: 10 });
    const authorRec = asAuthor.results.find((r: any) => r.id === "m-shared");
    expect(authorRec.hostSource).toEqual({ v: 1, host: "openclaw", kind: "run", id: "run-aaaaaaaa" }); // assertion: the author's own pointer, as the validated object

    const asOther: any = await makeSearch(agentCtx("agent-b")).post({ limit: 10 });
    const otherRec = asOther.results.find((r: any) => r.id === "m-shared");
    expect(otherRec).toBeDefined(); // assertion: the shared RECORD is readable
    expect(otherRec.hostSource).toBe("withheld"); // assertion: the pointer is withheld from a non-author
  });

  it("archived records stay excluded regardless of the scoping change", async () => {
    reset();
    memoryStore.set("live", { id: "live", agentId: "agent-1", visibility: "private", archived: false });
    memoryStore.set("gone", { id: "gone", agentId: "agent-1", visibility: "private", archived: true });
    const s = makeSearch(agentCtx("agent-1"));
    const res: any = await s.post({});
    expect(res.results.map((r: any) => r.id)).toEqual(["live"]);
  });

  // ─── singleton $distance-omission fallback ───────────────────────
  // This mock's Memory.search() never annotates `$distance` on returned
  // records (that's a Harper-computed sort-query field with no equivalent in
  // the in-memory mock) — so any test that takes the HNSW (qEmb-truthy)
  // branch below exercises the undefined-$distance fallback path by
  // construction, standing in for Harper's real singleton-result-set quirk
  // (see resources/SemanticSearch.ts's scoring block for the full writeup,
  // and test/integration/semantic-search-singleton-score.test.ts for the
  // real-Harper reproduction this was root-caused against).
  it("undefined $distance falls back to a point-lookup cosine computation instead of scoring 0", async () => {
    reset();
    // This is a LEGACY (hybrid-flag-OFF) path-specific regression test — the
    // undefined-$distance fallback (distanceToSimilarity / point-lookup cosine)
    // lives only in resources/SemanticSearch.ts's `else if (qEmb)` branch, not
    // in the hybrid path's RRF-fusion scoring. Since FLAIR_HYBRID_RETRIEVAL now
    // defaults ON (BM25 hybrid activation, 2026-07-08), pin it OFF explicitly
    // so this test keeps exercising the exact branch it documents, regardless
    // of the global default.
    const prevHybrid = process.env.FLAIR_HYBRID_RETRIEVAL;
    process.env.FLAIR_HYBRID_RETRIEVAL = "false";
    try {
      const qEmb = [1, 0, 0];
      // Orthogonal to qEmb — the pre-fix `?? 1` fallback and the fixed
      // point-lookup cosine computation would BOTH read as "not similar" here,
      // so this record is a control: it must never be mistaken for a match.
      memoryStore.set("m-orthogonal", { id: "m-orthogonal", agentId: "agent-1", content: "unrelated", visibility: "private", embedding: [0, 1, 0], embeddingModel: "mock-embedding-model" });
      // Identical to qEmb — cosineSimilarity == 1 exactly. Pre-fix this record
      // would score 0 (distanceToSimilarity(undefined ?? 1) === 0); post-fix it
      // must score a real positive similarity via the embedding point-lookup.
      memoryStore.set("m-identical", { id: "m-identical", agentId: "agent-1", content: "matches the query", visibility: "private", embedding: [1, 0, 0], embeddingModel: "mock-embedding-model" });

      const s = makeSearch(agentCtx("agent-1"));
      const res: any = await s.post({ queryEmbedding: qEmb, scoring: "raw", limit: 10 });

      const byId = new Map(res.results.map((r: any) => [r.id, r]));
      expect(byId.get("m-identical")?._score).toBe(1);
      expect(byId.get("m-orthogonal")?._score).toBe(0);
      // The read scope is in the conditions, so Harper gets no predicate (flair#3664).
      const vectorQueries = memoryQueries.filter((q) => q.sort?.attribute === "embedding");
      expect(vectorQueries.map((q) => typeof q.vectorFilter)).toEqual(["undefined"]);
    } finally {
      if (prevHybrid === undefined) delete (process.env as any).FLAIR_HYBRID_RETRIEVAL;
      else process.env.FLAIR_HYBRID_RETRIEVAL = prevHybrid;
    }
  });

  // ─── default scoring = "raw" (flair#623) ──────────────────────────────────
  // Measured 2026-07-08 via recall-eval.mjs against the live corpus: the
  // PREVIOUS default (`scoring: "composite"`) was net-HARMFUL — Δp@3 -0.38 to
  // -0.50 vs raw across repeated runs. Root cause, reproduced deterministically
  // here: compositeScore's durability-weight × recency-decay multiplier
  // (resources/scoring.ts) applies UNCONDITIONALLY (no relevance gate, unlike
  // retrievalBoost's RBOOST_RELEVANCE_FLOOR), and candidate-union RRF fusion
  // (resources/bm25.ts fuseRrfNormalized) only encodes RANK, not magnitude — a
  // rank-2 doc normalizes to ~0.984 regardless of how much weaker its actual
  // BM25 match was. So a ~40% durability/recency penalty easily swamps a ~1.6%
  // rank-based gap, sinking the objectively-best match below a `permanent`/
  // fresh but weaker one. This test builds exactly that pair and asserts the
  // now-default (scoring omitted) ranks by RAW relevance, not composite.
  it("scoring omitted defaults to raw (composite is opt-in only, flair#623)", async () => {
    reset();
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 3600_000).toISOString();
    // The objectively best BM25 match for q="widget" (term appears 3x) — but
    // `persistent` durability + 60 days old, so composite decays it hard.
    memoryStore.set("m-best-raw-match", {
      id: "m-best-raw-match", agentId: "agent-1", content: "widget widget widget",
      durability: "persistent", createdAt: sixtyDaysAgo, retrievalCount: 0,
    });
    // A much weaker BM25 match (term appears once among 3 tokens) — but
    // `permanent` durability + created "now", so composite never decays it.
    memoryStore.set("m-weak-raw-match-permanent", {
      id: "m-weak-raw-match-permanent", agentId: "agent-1", content: "gadget widget sprocket",
      durability: "permanent", createdAt: new Date().toISOString(), retrievalCount: 0,
    });

    const s = makeSearch(agentCtx("agent-1"));

    // flair#623 follow-up (2026-07-08): compositeScore's durability/recency
    // multiplier is now bounded + relevance-gated (resources/scoring.ts,
    // COMPOSITE_DISCOUNT_FLOOR), so scoring="composite" no longer reproduces
    // the bug either — the objectively-best match wins under BOTH modes now.
    // raw remains the default (below); composite is merely no longer
    // catastrophic for anyone who opts in.
    const composite: any = await s.post({ agentId: "agent-1", q: "widget", scoring: "composite", limit: 10 });
    expect(composite.results[0]?.id).toBe("m-best-raw-match");

    // scoring="raw" ranks by actual relevance — the strong match wins.
    const raw: any = await s.post({ agentId: "agent-1", q: "widget", scoring: "raw", limit: 10 });
    expect(raw.results[0]?.id).toBe("m-best-raw-match");

    // THE REGRESSION TEST: scoring omitted entirely must match "raw", not
    // "composite" — this is the default this PR flips.
    const defaulted: any = await s.post({ agentId: "agent-1", q: "widget", limit: 10 });
    expect(defaulted.results[0]?.id).toBe("m-best-raw-match");
    // _rawScore is only populated when scoring !== "raw" (see SemanticSearch.ts) —
    // undefined here confirms the default actually took the "raw" branch rather
    // than coincidentally landing in the same order.
    expect(defaulted.results[0]?._rawScore).toBeUndefined();

    // flair#504 Phase 2: every one of the three `q`-bearing calls above
    // (composite/raw/defaulted) is a SEARCH QUERY, never stored content —
    // SemanticSearch.ts's getEmbedding call site must pass 'query', never
    // 'document' (a 'document'-prefixed query would degrade recall, not
    // just fail to help it).
    expect(embedInputTypeCalls.length).toBeGreaterThan(0);
    expect(embedInputTypeCalls.every((t) => t === "query")).toBe(true);
  });
});

// ─── flair#1245: text-derived temporal intent must BOOST, not hard-EXCLUDE ───
// These exercise the SHIPPED SemanticSearch.post() → retrieveCandidates() path
// through this file's mocked Harper. getEmbedding() is stubbed to return null
// (see the module-level mock above), so every `q`-bearing call here takes the
// hybrid BM25 corpus leg, where the per-record temporal gate (sinceDate against
// record.createdAt) is applied by isAllowedBm25Candidate() in
// resources/bm25-filter.ts — the exact mechanism #1245 misfired through. A
// single rank-1 BM25 candidate RRF-normalizes to rawScore 1.0, so under
// scoring="raw" the reported _score IS the temporalBoost multiplier, which
// makes the boost directly observable.
describe("SemanticSearch.post() — flair#1245 temporal intent BOOSTS, never hard-EXCLUDEs", () => {
  const THIRTY_DAYS_AGO = () => new Date(Date.now() - 30 * 24 * 3600_000).toISOString();

  // TEST 1 — the #1245 regression control. An incidental temporal word in the
  // query TEXT ("today", as in the canary's slogan) must not drop on-topic
  // records that predate the derived window. Pre-fix this returned 0 results.
  // MUTATION-CHECK anchor: re-adding `sinceDate = <today-midnight>` in the
  // "today" branch of SemanticSearch.ts makes THIS test fail (0 results).
  it("flair#1245 regression: an incidental temporal word boosts but never hard-excludes an older on-topic record", async () => {
    reset();
    memoryStore.set("slogan-1", {
      id: "slogan-1", agentId: "agent-1",
      content: "widget slogans for the campaign", createdAt: THIRTY_DAYS_AGO(),
    });
    const s = makeSearch(agentCtx("agent-1"));
    // "today" appears incidentally; the query is about widget slogans, and the
    // one matching record was created 30 days ago.
    const res: any = await s.post({ agentId: "agent-1", q: "widget slogans for today", limit: 10 });
    expect(res.results.length).toBeGreaterThan(0);
    expect(res.results.map((r: any) => r.id)).toContain("slogan-1");
  });

  // TEST 2 — the soft nudge survives AND nothing is excluded. temporalBoost is
  // a flat multiplier (semantic-retrieval-core.ts: `finalScore *= temporalBoost`),
  // so with scoring="raw" the _score ratio between the boosted and plain query
  // reads back the boost directly. Since flair#985 the raw `_score` is an
  // ABSOLUTE value (here, with no embeddings, the +0.05 substring keyword
  // bump), not the rank-normalized 1.0 — so the record content must
  // substring-match BOTH query strings for the ratio to be observable on a
  // non-zero base. Recency ORDERING (recent above older) is a
  // separate mechanism — compositeScore's recency decay — untouched by this
  // fix; this test proves only what the fix guarantees: the boost is still
  // applied and the older record is not filtered out.
  it("flair#1245: the temporalBoost soft nudge is preserved, and the older record is never hard-excluded", async () => {
    reset();
    memoryStore.set("old-widget", {
      id: "old-widget", agentId: "agent-1", content: "widget notes today", createdAt: THIRTY_DAYS_AGO(),
    });
    const s = makeSearch(agentCtx("agent-1"));
    // Same single record is rank-1 in both queries ⇒ identical rawScore; the
    // ONLY difference is the incidental "today" ⇒ temporalBoost 1.5.
    const plain: any = await s.post({ agentId: "agent-1", q: "widget notes", scoring: "raw", limit: 10 });
    const boosted: any = await s.post({ agentId: "agent-1", q: "widget notes today", scoring: "raw", limit: 10 });

    // (a) NOT EXCLUDED: the 30-day-old record surfaces under the temporal query.
    const boostedRec = boosted.results.find((r: any) => r.id === "old-widget");
    const plainRec = plain.results.find((r: any) => r.id === "old-widget");
    expect(boostedRec).toBeDefined();
    expect(plainRec).toBeDefined();

    // (b) BOOST PRESERVED: "today" multiplies the score by 1.5; it does not filter.
    expect(boostedRec._score).toBeGreaterThan(plainRec._score);
    expect(boostedRec._score / plainRec._score).toBeCloseTo(1.5, 2);
  });

  // TEST 3 — the positive control proving intentional filtering is intact. The
  // EXPLICIT `since` API param (SemanticSearch.ts's `since ? new Date(since) : null`,
  // deliberately left untouched) must STILL hard-filter older records out.
  it("flair#1245: an explicit `since` param still hard-filters (intentional time-filtering unchanged)", async () => {
    reset();
    memoryStore.set("old-widget", {
      id: "old-widget", agentId: "agent-1", content: "widget notes", createdAt: THIRTY_DAYS_AGO(),
    });
    memoryStore.set("new-widget", {
      id: "new-widget", agentId: "agent-1", content: "widget notes", createdAt: new Date().toISOString(),
    });
    const s = makeSearch(agentCtx("agent-1"));
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
    const res: any = await s.post({ agentId: "agent-1", q: "widget notes", since: sevenDaysAgo, limit: 10 });
    const ids = res.results.map((r: any) => r.id);
    expect(ids).toContain("new-widget");     // within the explicit window
    expect(ids).not.toContain("old-widget"); // 30 days old ⇒ hard-excluded by `since`
  });
});

describe("SemanticSearch.post() — flair#1358 includeLegs is opt-in and does not change results", () => {
  it("default response has no legs key (regression lock: already-shipped byte shape)", async () => {
    reset();
    memoryStore.set("m1", { id: "m1", agentId: "agent-1", content: "alpha", visibility: "private" });
    memoryStore.set("m2", { id: "m2", agentId: "agent-1", content: "beta", visibility: "private" });
    const s = makeSearch(agentCtx("agent-1"));
    const res: any = await s.post({ agentId: "agent-1", limit: 10 });
    expect("legs" in res).toBe(false);
    expect(Array.isArray(res.results)).toBe(true);
  });

  it("includeLegs:true reports a PRE-slice fused pool when results are sliced (this change; Bugbot)", async () => {
    // Six in-scope rows, limit 1. SemanticSearch overfetches (limit×5) then
    // slices. legs.fused must be the pool, not a copy of results — a wiring
    // slip that set fused = results.map(id) would keep the old 2-row/limit-10
    // test green and make every Harper-arm record report pool == topK.
    const seed = () => {
      for (const id of ["m1", "m2", "m3", "m4", "m5", "m6"]) {
        memoryStore.set(id, { id, agentId: "agent-1", content: `row ${id}`, visibility: "private" });
      }
    };
    reset(); seed();
    const withLegs: any = await makeSearch(agentCtx("agent-1")).post({
      agentId: "agent-1", limit: 1, includeLegs: true,
    });
    expect(withLegs.results).toHaveLength(1);
    expect(withLegs.legs.fused.length).toBeGreaterThan(withLegs.results.length);
    expect(withLegs.legs.fused.length).toBe(6);
    expect(withLegs.results.map((r: any) => r.id)).toEqual(withLegs.legs.fused.slice(0, 1));
  });

  it("includeLegs:true adds per-leg ids and does not change ranked result ids (this change)", async () => {
    // Two posts on one store would differ in retrievalCount/lastRetrieved
    // (hit-tracking) — that is already-shipped behaviour, not this flag.
    // Compare ranked ids from two fresh stores instead.
    const seed = () => {
      memoryStore.set("m1", { id: "m1", agentId: "agent-1", content: "alpha", visibility: "private" });
      memoryStore.set("m2", { id: "m2", agentId: "agent-1", content: "beta", visibility: "private" });
    };
    reset(); seed();
    const plain: any = await makeSearch(agentCtx("agent-1")).post({ agentId: "agent-1", limit: 10 });
    reset(); seed();
    const withLegs: any = await makeSearch(agentCtx("agent-1")).post({ agentId: "agent-1", limit: 10, includeLegs: true });
    expect(withLegs.results.map((r: any) => r.id)).toEqual(plain.results.map((r: any) => r.id));
    expect("legs" in plain).toBe(false);
    expect(withLegs.legs).toBeDefined();
    expect(withLegs.legs.fused.sort()).toEqual(plain.results.map((r: any) => r.id).sort());
    expect(Array.isArray(withLegs.legs.bm25)).toBe(true);
    expect(Array.isArray(withLegs.legs.hnsw)).toBe(true);
  });
});
