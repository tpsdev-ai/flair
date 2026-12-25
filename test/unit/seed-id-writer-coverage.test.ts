import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { rawTableWriteSites } from "../helpers/raw-table-writers";

/**
 * seed-id-writer-coverage.test.ts — flair#2141 S2: classify raw Memory write
 * sites detected by the inventory helper for the reserved id.
 *
 * The guarded Resource paths require the operator source: an authenticated
 * Basic administrator or a deliberate internal call. No storage hook sees
 * every Memory write, so those paths call a reserved-id decision before
 * writing (`reservedSeedWriteDenial`, or `reservedSeedFeedWriteDenial` for the
 * feed, which refuses a reserved seed id outright). This test inventories raw
 * Memory write sites in its supported source patterns and classifies each as:
 *
 *   GUARDED     — the decision runs on the ids this write can land on;
 *   OPERATOR    — the route already requires the operator source;
 *   BOOKKEEPING — lastReflected and embedding backfill update selected fields;
 *                 usage recording can take an agent-supplied id;
 *   SERVER      — the server selects the rows (a sweep, a migration, a row it
 *                 just wrote under a generated id), or another table, or a
 *                 read-only alias.
 *
 * A new raw writer detected by the inventory fails until classified. This
 * test does not establish coverage for every possible write path.
 */

const classified = new Map<string, string>();
const add = (file: string, sites: string[], reason: string) => {
  for (const site of sites) classified.set(`resources/${file}.ts:${site}`, reason);
};

// ── GUARDED ──
add("write-journal", ["alias-source:(databases as any).flair.Memory#1"], "Identifies successor undo pause points.");
add("write-journal", ["alias-source:(databases as any)?.flair?.Memory#1"], "SERVER: a read-only primaryStore handle for the compensation write lock (flair#2950).");
add("write-journal", ["writer:this.transactions.delete#1", "writer:this.staged.delete#1"], "In-memory journal bookkeeping.");

add("Memory", ["writer:table.put#1"],
  "GUARDED: reached through Memory.delete's reserved-id and writeSkillDelete's reserved-subject decisions; the retry re-checks the stored row identity and caller authority.");
add("MemoryArchive", ["writer:Memory.put#1"], "GUARDED: Memory.put().");
add("AutoPromoteCandidates", ["writer:MemoryCls.put#1"], "GUARDED: Memory.put() (static Cls.put routes through its override).");
add("AutoPromoteCandidates", ["writer:(databases as any).flair.MemoryCandidate.put#1", "writer:(databases as any).flair.MemoryCandidate.put#2"], "OTHER TABLE: MemoryCandidate writes (the recorded promoted-row identity and the status update), not Memory rows.");
add("Memory", [
  "writer:cls.create#1", "writer:(databases as any).flair.Memory.post#1",
  "writer:(databases as any).flair.Memory.put#3",
  "writer:(databases as any).flair.Memory.put#4",
  "writer:(databases as any).flair.Memory.update#1",
  "writer:super.patch#1",
  "writer:(databases as any).flair.Memory.delete#1",
], "GUARDED: Memory.post/put/patch/delete call the decision on the URL and body ids first (the put _reindex branch included).");
add("Memory", ["alias-source:(databases as any).flair.Memory#12"],
  "SERVER: a read-only table handle for the reindex post-commit confirmation (flair#2478 slice 3c); it writes no row.");
add("Memory", ["writer:(databases as any).flair.Memory.put#1", "writer:(databases as any).flair.Memory.put#2"],
  "GUARDED: closeSupersededRecord and stageGrantedClose close `supersedes`, which validateAndAuthorizeSupersedes ran through the decision before the new row was written.");
add("MemoryFeed", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"],
  "GUARDED: FeedMemories.post calls the decision on the body id before the write-back through the shared helper (flair#2354).");
add("MemoryFeed", ["writer:table.put#1"],
  "GUARDED: the full-row put of the table adapter FeedMemories.post hands the shared write-back helper (flair#2561); the helper writes only the row it plans under `record.id`, which is the body or URL id the decision ran on, or a server-generated `<agentId>-<time>-<uuid>` id.");
add("MemoryFeed", ["writer:(databases as any).flair.Memory.update#1"],
  "GUARDED: the dedup expiry repair (flair#2358) calls the decision on the id it writes before the incremental update (flair#2470).");
add("Federation", ["writer:writeBackCommittedRow#1"],
  "SERVER: another table — the Presence receipt branch (flair#2578 slice 1) writes a Presence row only; the reserved-seed decision is about Memory ids.");
add("Federation", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "SERVER: a read-only table handle for the per-id write-lock store (flair#2478 slice 3c); it writes no row.");
add("Federation", ["writer:writeBackCommittedRow#2"],
  "GUARDED: the merge of every synced table skips a reserved id (seed_id_not_federated) before the write-back through the shared helper (flair#2450).");
add("skill-version-write", ["writer:(databases as any).flair.Memory.put#1", "writer:(databases as any).flair.Memory.put#2"],
  "GUARDED: the transactional skill writer (flair#2139 S2) is reached only after Memory.post/put/delete or FeedMemories ran the reserved-id decision on the write's ids; the successor upsert and predecessor close ride the same transaction.");
add("skill-version-write", ["alias-source:(databases as any).flair?.Memory#1"],
  "SERVER: a table handle (resolveSkillHead searches the live skill head).");
add("skill-version-write", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "SERVER: a read-only primaryStore handle for the confirmation and compensation write locks (flair#2950).");
add("skill-version-write", ["writer:table.put#1", "alias-source:(databases as any).flair?.Memory#2"],
  "GUARDED: retries use the predecessor id checked by the reserved-id decision.");

// ── OPERATOR ──
add("AgentSeed", ["writer:(databases as any).flair.Memory.put#1"],
  "OPERATOR: POST /AgentSeed requires the operator source (authorizeSoulWrite), the authority the reservation asks for.");
add("MemoryPurge", ["writer:memory.delete#1"],
  "OPERATOR: POST /MemoryPurge requires the operator source (soulWriteSource in allowCreate), the authority the reservation asks for.");
add("RestoreSkill", ["writer:memory().put#1"],
  "OPERATOR: POST /RestoreSkill requires the operator source (skillWriteSource in allowCreate and in post), the authority the reservation asks for.");

// ── BOOKKEEPING (deliberately open; see the distinctions above) ──
add("Memory", ["writer:patchRecord#1"],
  "BOOKKEEPING: lastReflected on each derivedFrom source of a new row.");
add("usage-recording", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"],
  "BOOKKEEPING: usageCount + 1 and commit marker on a row the caller can read, through the shared write-back helper (flair#2441), under the id's per-id Memory write lock (flair#2478 slice 3b); the rest of the row is the stored row.");
add("auth-middleware", ["writer:request.headers?.delete#1", "writer:request.headers?.delete#2"], "Removes a refused principal's Authorization and session Cookie headers from the request on public metadata (flair#2084): a Harper request header, not a Memory writer.");
add("auth-middleware", ["writer:writeBackCommittedRow#1"],
  "BOOKKEEPING: the embedding backfill for the id of a Memory write that already succeeded (and so passed the decision), through the shared helper (flair#2354), under the id's per-id Memory write lock (flair#2478).");
add("MemoryReflect", ["writer:patchRecord#1"],
  "BOOKKEEPING: lastReflected on the rows a reflection run read, under each id's per-id Memory write lock (flair#2478).");
add("MemoryReflect", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "The per-id Memory write-lock handle for the lastReflected stamp; it performs no Memory row write (flair#2478).");

// ── SERVER ──
add("MemoryMaintenance", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:(databases as any).flair.Memory.delete#1", "writer:(databases as any).flair.Memory.update#1"],
  "SERVER: the sweep selects rows by state (expired ephemeral, closed, old session notes). The seed row is persistent and closing it by supersede requires the operator-source decision.");
add("MemoryMaintenance", ["writer:table.delete#1"], "SERVER: MemoryHostSource pointer rows, another table.");
add("MemoryReindex", ["writer:writeBackCommittedRow#1"], "SERVER: admin-only re-PUT of each stored row with its own stored fields, through the shared helper (flair#2354).");
add("MemoryReindex", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "SERVER: a read-only table handle for the per-id write-lock store (flair#2478 slice 3c); it writes no row.");
add("promotion-stamp", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"],
  "SERVER: stamps a row the promotion just wrote through Memory.put under a server-generated id, via the shared write-back helper (flair#2354).");
add("promotion-stamp", ["writer:table.update#1"],
  "SERVER: stamps, in the manual promotion's own write transaction, the row it staged through Memory.put under a server-generated id — an incremental verdict update (flair#2478 slice 2).");
add("migrations/embedding-stamp", [
  "writer:table.update#1",
], "SERVER: the migration re-embeds a server-selected row through the raw table handle when its id ends in the `.content` property suffix — an id the by-id HTTP regen path cannot address; an incremental update of only the embedding fields (flair#2465), under the id's per-id Memory write lock (flair#2478).");
add("migrations/graph-heal", ["writer:table.put#1"], "SERVER: boot migration over server-selected rows.");
add("migrations/synthetic-test-migration", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1", "writer:writeBackCommittedRow#1"], "SERVER: boot migration over server-selected rows, through the shared write-back helper (flair#2354).");
add("migrations/visibility-backfill", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"], "SERVER: boot migration over server-selected rows, through the shared write-back helper (flair#2354).");
add("hit-tracking", [
  "writer:this.pending.delete#1",
  "writer:this.cache.delete#1",
  "writer:this.tails.delete#1",
  "writer:this.pending.delete#2",
  "writer:this.tables.stats.put#1",
  "writer:table.put#1",
  "writer:table.delete#1",
], "SERVER: the MemoryHitStat table and in-memory maps, not Memory rows.");
add("AgentSeed", ["writer:(databases as any).flair.Agent.put#1", "writer:(databases as any).flair.Soul.put#1"], "SERVER: other tables.");
add("Federation", [
  "writer:(databases as any).flair.Instance.put#1",
  "writer:(databases as any).flair.PairingToken.put#1",
  "writer:(databases as any).flair.Peer.put#1",
  "writer:(databases as any).flair.Peer.put#2",
  "writer:(databases as any).flair.Peer.put#3",
  "writer:(databases as any).flair.SyncLog.put#1",
], "SERVER: other tables.");
add("MemoryReflect", ["writer:(databases as any).flair.MemoryCandidate.put#1"], "SERVER: another table.");
add("usage-recording", ["writer:(databases as any).flair.MemoryUsage.put#1"], "SERVER: another table.");
add("Memory", ["alias-source:(databases as any).flair.Memory#3"],
  "SERVER: confirmSkillDelete reads the committed row and supplies the guarded close retry's table handle; its put is classified above.");
add("Memory", ["alias-source:(databases as any).flair?.Memory#1"],
  "SERVER: a read-only primaryStore handle for the dropped-removal evidence read (getEntry with uncachedRead); it writes no row.");
add("Memory", ["alias-source:(databases as any).flair.Memory#15", "alias-source:(databases as any).flair.Memory#16"],
  "SERVER: read-only version handles for the DELETE pin's store reads and the post-commit replacement check; they write no row.");
add("Memory", ["alias-source:flair?.Memory#1"],
  "SERVER: a read-only store handle for the DELETE snapshot and staged-write census; it writes no row.");
for (const [file, alias] of [
  ["Memory", "alias-source:(databases as any).flair.Memory#1"],
  ["Memory", "alias-source:(databases as any).flair.Memory#4"],
  // The committed-row confirms and post-commit verification reads: #4 the
  // re-embed's confirm (flair#2465) and #5 its post-commit verification
  // (flair#2656); #6 the class heritage. #7/#9/#10/#14 are the Memory PUT,
  // composed PUT, PATCH and ordinary PUT verifyWrittenRow reads; #8/#11/#13
  // feed confirmCommittedRow the Memory PUT new row, the reindex re-PUT and
  // the composed PUT: committed-row reads only.
  ["Memory", "alias-source:(databases as any).flair.Memory#5"],
  ["Memory", "alias-source:(databases as any).flair.Memory#6"],
  ["Memory", "alias-source:(databases as any).flair.Memory#7"],
  ["Memory", "alias-source:(databases as any).flair.Memory#8"],
  ["Memory", "alias-source:(databases as any).flair.Memory#9"],
  ["Memory", "alias-source:(databases as any).flair.Memory#10"],
  ["Memory", "alias-source:(databases as any).flair.Memory#11"],
  ["Memory", "alias-source:(databases as any).flair.Memory#13"],
  ["Memory", "alias-source:(databases as any).flair.Memory#14"],
  // The derivedFrom lastReflected patchRecord's table handle (flair#2478); its
  // patch writer is classified as BOOKKEEPING above.
  ["Memory", "alias-source:(databases as any).flair.Memory#2"],
  // The write-lock store handle (flair#2478) — a read of primaryStore, never a write.
  ["Memory", "alias-source:(databases as any)?.flair?.Memory#1"],
  ["AdminMemory", "alias-source:(databases as any).flair.Memory#1"],
  ["Federation", "alias-source:(databases as any).flair.Memory#1"],
  ["MemoryReflect", "alias-source:(databases as any).flair.Memory#1"],
  // The lastReflected patchRecord's table handle (flair#2478); its patch writer
  // is classified as BOOKKEEPING above.
  ["MemoryReflect", "alias-source:(databases as any).flair.Memory#2"],
  ["MemoryReindex", "alias-source:(databases as any).flair.Memory#1"],
  ["auth-middleware", "alias-source:(databases as any).flair.Memory#1"],
  ["promotion-stamp", "alias-source:(databases as any).flair.Memory#1"],
  ["hit-tracking", "alias-source:(databases as any).flair?.Memory#1"],
  ["health", "alias-source:db.flair?.Memory#1"],
  ["migration-boot", "alias-source:flair?.Memory#1"],
  ["bm25-index-service", "alias-source:(databases as any).flair?.Memory#1"],
  // subscribeInProcess (resources/table-subscription-policy.ts) calls only the
  // table's subscribe(): the BM25 feed and FeedMemories' two subscriptions.
  ["bm25-index-service", "alias-source:(databases as any).flair.Memory#1"],
  ["MemoryFeed", "alias-source:(databases as any).flair.Memory#2"],
  ["MemoryFeed", "alias-source:(databases as any).flair.Memory#3"],
  ["MemoryPurge", "alias-source:(databases as any).flair?.Memory#1"],
  ["RestoreSkill", "alias-source:(databases as any).flair.Memory#1"],
  ["embedding-space-guard", "alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  ["migrations/embedding-stamp", "alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  ["migrations/graph-heal", "alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  ["migrations/synthetic-test-migration", "alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  ["migrations/visibility-backfill", "alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
]) {
  add(file, [alias], "SERVER: a table handle; its writes, if any, are the sites classified above.");
}

test("raw Memory write sites detected by the inventory are classified for the reserved seed id", () => {
  const sites = [...new Glob("{resources,src}/**/*.ts").scanSync(".")].flatMap((file) => rawTableWriteSites(file, readFileSync(file, "utf8"), "Memory"));
  expect(sites.filter((site) => !classified.has(site.key)).map((site) => site.key)).toEqual([]);
  expect([...classified.keys()].filter((key) => !sites.some((site) => site.key === key))).toEqual([]);
});

/**
 * The end of a guard decision that STOPS the method on a denial:
 * `const X = [await ]<call>(...);` immediately followed by `if (X) return X;`
 * (or `if (X.denial) return X.denial;` when `denialField` is given). -1 when
 * the decision is absent or its denial is not returned right there, so a
 * decision whose result is ignored fails the checks below.
 */
function denialReturnEnd(body: string, call: string, denialField?: string): number {
  const escaped = call.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const result = denialField ? `\\1\\.${denialField}` : "\\1";
  const re = new RegExp(`const (\\w+) = (?:await )?${escaped}\\([\\s\\S]*?\\);\\s*if \\(${result}\\) return ${result};`);
  const match = re.exec(body);
  return match ? match.index + match[0].length : -1;
}

function refusalReturnEnd(src: string, reason: string): number {
  const match = new RegExp(`return\\s+\\{\\s*reason: "${reason}"\\s*\\};`).exec(src);
  return match ? match.index + match[0].length : -1;
}

const WRITES = ["super.put(", "super.patch(", "writeMemoryRowPost(", ".flair.Memory.put(", ".flair.Memory.post(", ".flair.Memory.delete("];

/** Every write in `body` (each of `writes`) sits after `stop`. */
function expectWritesAfter(body: string, stop: number, label: string, writes: string[] = WRITES): void {
  expect(stop, `${label}: the decision is missing or its denial does not stop the method`).toBeGreaterThan(-1);
  for (const write of writes) {
    const at = body.indexOf(write);
    if (at !== -1) expect(at, `${label}: ${write} before the decision stops the method`).toBeGreaterThan(stop);
  }
}

/** The body of `  async <name>(` up to the next class method. */
function methodBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `${signature} not found`).toBeGreaterThan(-1);
  const next = src.indexOf("\n  async ", start + 1);
  return src.slice(start, next === -1 ? undefined : next);
}

test("the listed entry paths run the decision, and its denial stops the path before it writes", () => {
  const memory = readFileSync("resources/Memory.ts", "utf8");
  for (const signature of ["  async post(content: any, context?: any) {", "  async put(content: any, query?: any) {", "  async patch(content: any, query?: any) {"]) {
    const body = methodBody(memory, signature);
    expect(body, `${signature} does not call the decision`).toContain('refuseReservedSeedWrite("Memory", writeTargetIds(this, content)');
    expectWritesAfter(body, denialReturnEnd(body, "refuseReservedSeedWrite"), signature);
  }
  const del = methodBody(memory, "  async delete(id: any) {");
  expect(del, "delete() does not call the decision on its id").toContain('reservedSeedWriteDenial(\n      "Memory", [id,');
  expectWritesAfter(del, denialReturnEnd(del, "reservedSeedWriteDenial"), "delete()");

  const supersede = memory.slice(memory.indexOf("async function validateAndAuthorizeSupersedes("));
  const supersedeBody = supersede.slice(0, supersede.indexOf("\n}\n"));
  expect(supersedeBody).toContain('reservedSeedWriteDenial("Memory", [content.supersedes], ctx, auth)');
  expect(supersedeBody, "the supersede decision's denial is not returned").toMatch(/const seedDenial = reservedSeedWriteDenial\("Memory", \[content\.supersedes\], ctx, auth\);\s*if \(seedDenial\) return refuse\(seedDenial\);/);
  for (const signature of ["  async post(content: any, context?: any) {", "  async put(content: any, query?: any) {"]) {
    const body = methodBody(memory, signature);
    expect(body, `${signature} does not validate supersedes`).toContain("validateAndAuthorizeSupersedes(content, auth, ctx,");
    // The _reindex branch of put() writes earlier but never reaches a supersede;
    // the new-row write (`.flair.Memory.put(content, c)`, not the reindex
    // `put(reindexRow, c)`) and the close must come after the denial returns.
    expectWritesAfter(body, denialReturnEnd(body, "validateAndAuthorizeSupersedes", "denial"), `${signature} supersedes`,
      ["writeMemoryRowPost(", ".flair.Memory.put(content, c)", "closeSupersededIfNeeded("]);
  }

  const feed = readFileSync("resources/MemoryFeed.ts", "utf8");
  expect(feed).toContain('reservedSeedFeedWriteDenial("Memory", [...writeTargetIds(this, content), content?.supersedes])');
  expectWritesAfter(feed, denialReturnEnd(feed, "reservedSeedFeedWriteDenial"), "FeedMemories.post", [...WRITES, "table.put(", "writeBackCommittedRow("]);

  const federation = readFileSync("resources/Federation.ts", "utf8");
  const skip = refusalReturnEnd(federation, "seed_id_not_federated");
  expect(skip, "the seed skip does not stop the record").toBeGreaterThan(-1);
  expect(federation.indexOf("await writeBackCommittedRow(", skip)).toBeGreaterThan(skip);
});

test("the listed entry paths run the .content-suffix id decision on the ids it writes, and its denial stops the path before it writes", () => {
  // The decision's inputs: the bound id and body ids (writeTargetIds), and the
  // request target too (#2343 added it for POST), so a suffix only in the URL counts.
  const memory = readFileSync("resources/Memory.ts", "utf8");
  for (const [signature, call] of [
    ["  async post(content: any, context?: any) {", "refuseContentSuffixId(writeTargetIds(this, content), context);"],
    ["  async put(content: any, query?: any) {", "refuseContentSuffixId(writeTargetIds(this, content), query);"],
    ["  async patch(content: any, query?: any) {", "refuseContentSuffixId(writeTargetIds(this, content), query);"],
  ] as const) {
    const body = methodBody(memory, signature);
    expect(body, `${signature} does not run the decision on its write ids`).toContain(`const contentSuffixDenial = ${call}`);
    expectWritesAfter(body, denialReturnEnd(body, "refuseContentSuffixId"), signature);
  }
  const del = methodBody(memory, "  async delete(id: any) {");
  expect(del, "delete() does not run the decision on its id").toContain(
    "refuseContentSuffixId(\n      [id, ...writeTargetIds(this, id && typeof id === \"object\" ? id : undefined)], id,\n    );",
  );
  expectWritesAfter(del, denialReturnEnd(del, "refuseContentSuffixId"), "delete()");

  const feed = readFileSync("resources/MemoryFeed.ts", "utf8");
  expect(feed, "FeedMemories.post does not run the decision on its write ids").toContain("const contentSuffixDenial = refuseContentSuffixId(writeTargetIds(this, content));");
  expectWritesAfter(feed, denialReturnEnd(feed, "refuseContentSuffixId"), "FeedMemories.post");

  // The federation merge: the predicate runs on the id of the row it writes
  // (`mergedData`), the skip stops the record, and the put of that row follows.
  const federation = readFileSync("resources/Federation.ts", "utf8");
  const guard = /if \(record\.table === "Memory" && endsWithContentSelectorSuffix\(mergedData\.id\)\) \{\s*return\s+\{\s*reason: "content_suffix_id_not_federated"\s*\};/.exec(federation);
  expect(guard, "the federation merge does not test endsWithContentSelectorSuffix(mergedData.id) before skipping, or the skip does not stop the record").not.toBeNull();
  const skip = refusalReturnEnd(federation, "content_suffix_id_not_federated");
  expect(skip).toBe(guard!.index + guard![0].length);
  expect(federation.indexOf("await writeBackCommittedRow(", skip), "the merge does not write the row the predicate checked after the skip").toBeGreaterThan(skip);
});

test("a new direct, aliased or computed Memory writer fails classification", () => {
  for (const source of [
    "databases.flair.Memory.put(row)",
    "const memory = databases.flair.Memory; memory.delete(id)",
    "patchRecord(databases.flair.Memory, id, data)",
    'const db = databases.flair; db["Memory"].patch(row)',
  ]) {
    const sites = rawTableWriteSites("resources/NewWriter.ts", source, "Memory");
    expect(sites.some((site) => site.kind === "writer" && !classified.has(site.key)), source).toBe(true);
  }
});
