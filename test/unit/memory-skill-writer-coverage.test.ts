import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { rawTableWriteSites } from "../helpers/raw-table-writers";

/**
 * memory-skill-writer-coverage.test.ts — the coverage gate for flair#1542's
 * SkillScan-on-every-skill-write rule.
 *
 * A skill is a Memory tagged "skill". The SkillScan gate (resources/skill-write.ts's
 * skillScanGate) lives INSIDE Memory.post() and Memory.put() — the two central
 * write paths — so any write that flows through them is gated automatically.
 * The risk this test closes is a NEW raw Memory write site that persists a
 * skill-tagged row WITHOUT routing through post()/put() (e.g. a future
 * `databases.flair.Memory.put(...)` in some new module): that site would write
 * a skill with NO SkillScan gate and NO forced durability, silently reopening
 * the exact hole flair#1542 closes.
 *
 * Same discipline as test/unit/soul-writer-coverage.test.ts: enumerate EVERY
 * raw Memory write site (put/update/patch/patchRecord/patchRecordSilent, plus
 * every table alias) via rawTableWriteSites, and require an explicit
 * classification for each. The classification is the policy — every sink that
 * can carry a skill-tagged row is declared GATED (SkillScan + forced
 * durability), REJECTING (400 skill_write_path), or SKIPPING
 * (skill_not_federated), or preserves existing content and tags; other sinks
 * write non-skill rows, a different table, or perform no Memory row write through the alias. A new
 * unclassified writer fails the build — the "unscanned skill-writer" tripwire.
 */

const classified = new Map<string, string>();
const add = (file: string, sites: string[], reason: string) => {
  for (const site of sites) classified.set(`resources/${file}.ts:${site}`, reason);
};

// ── GATED skill-writer sinks (run SkillScan + forced durability) ──
add("write-journal", ["alias-source:(databases as any).flair.Memory#1"], "Identifies successor undo pause points.");
add("write-journal", ["alias-source:(databases as any)?.flair?.Memory#1"], "Read-only primaryStore handle for the compensation write lock (flair#2950). No write through this handle.");
add("write-journal", ["writer:this.transactions.delete#1", "writer:this.staged.delete#1"], "In-memory journal bookkeeping.");

add("MemoryArchive", ["writer:Memory.put#1"], "Guarded by Memory.put().");
add("AutoPromoteCandidates", ["writer:MemoryCls.put#1"], "Guarded by Memory.put() (static Cls.put routes through its override).");
add("AutoPromoteCandidates", ["writer:(databases as any).flair.MemoryCandidate.put#1", "writer:(databases as any).flair.MemoryCandidate.put#2"], "MemoryCandidate writes (the recorded promoted-row identity and the status update) — not a Memory row.");
add("Memory", ["writer:cls.create#1", "writer:(databases as any).flair.Memory.post#1", "writer:(databases as any).flair.Memory.put#4"],
  "Skill-writer: routes through the SkillScan gate + forced durability in Memory.post()/put() (flair#1542).");
add("skill-version-write", ["writer:(databases as any).flair.Memory.put#1"],
  "Memory post/put and FeedMemories scan the merged successor body before calling this writer.");
add("skill-version-write", ["writer:table.put#1"],
  "Re-applies a version close from a fresh committed read when the queued close did not land (flair#2645).");
add("skill-version-write", ["alias-source:(databases as any).flair?.Memory#2"],
  "Post-commit close confirmation handle: reads the committed predecessor and successor, and the close retry's `table.put` (above) writes through it (flair#2645).");

// ── REJECTING skill-writer sinks (400 skill_write_path) ──
add("Memory", ["writer:super.patch#1"],
  "Skill-writer: REJECTS skill-tagged patches (400 skill_write_path) — patch() routes past put()'s gate (flair#1542).");
add("AgentSeed", ["writer:(databases as any).flair.Memory.put#1"],
  "Skill-writer: REJECTS skill-tagged starter memories (400 skill_write_path) — admin-only seed bypasses the gate (flair#1542).");

// ── SKIPPING skill-writer sinks (skill_not_federated) ──
add("Federation", ["writer:writeBackCommittedRow#2"],
  "Skill-writer: SKIPS skill-tagged rows (skill_not_federated) — skills are local, never synced (flair#1542); every synced table's merge is the write-back above.");

// ── Existing-row writes preserving content and tags ──
add("MemoryFeed", ["writer:(databases as any).flair.Memory.update#1"],
  "Dedup expiry repair (flair#2358): an incremental update of only `expiresAt`, content and tags stay as stored (flair#2470).");
add("skill-version-write", ["writer:(databases as any).flair.Memory.put#2"],
  "Skill predecessor close: preserves stored content and tags.");
add("Memory", ["writer:(databases as any).flair.Memory.update#1"],
  "Re-embed request (flair#2465): an incremental update of only embedding/embeddingModel/updatedAt/embeddedContentHash, plus instanceToken on a legacy row that has none (flair#2478), for a locally computed vector; it does not carry the re-read row's other fields.");
add("Memory", ["writer:(databases as any).flair.Memory.put#3"],
  "Admin-only _reindex re-PUT (reindex_admin_only gate) — preserves existing content and tags.");
add("Memory", ["writer:(databases as any).flair.Memory.put#1"],
  "closeSupersededRecord: read-modify-write close of an existing record (stamps validTo), preserves existing content/tags — not a new skill write.");
add("Memory", ["writer:table.put#1"],
  "confirmSkillDelete: closes the freshly read skill row without changing its content or tags (flair#2642).");
add("Memory", ["writer:(databases as any).flair.Memory.put#2"],
  "stageGrantedClose: read-modify-write close of an existing record (stamps validTo), staged in the successor's transaction; preserves existing content/tags — not a new skill write.");
// ── Bookkeeping, removal and table aliases inside Memory.ts ──
add("Memory", ["writer:patchRecord#1"],
  "derivedFrom/lastReflected bookkeeping patch — never writes skill content.");
add("Memory", ["writer:(databases as any).flair.Memory.delete#1"],
  "Memory.delete(): removal, not a write.");
add("Memory", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any).flair.Memory#3", "alias-source:(databases as any).flair.Memory#4", "alias-source:(databases as any).flair.Memory#5", "alias-source:(databases as any).flair.Memory#6", "alias-source:(databases as any).flair.Memory#7", "alias-source:(databases as any).flair.Memory#8", "alias-source:(databases as any).flair.Memory#9", "alias-source:(databases as any).flair.Memory#10", "alias-source:(databases as any).flair.Memory#11", "alias-source:(databases as any).flair.Memory#13", "alias-source:(databases as any).flair.Memory#14", "alias-source:(databases as any)?.flair?.Memory#1"],
  "Table handles: #1 reads the derivedFrom lastReflected stamp's committed source row; #3 supplies confirmSkillDelete's reads and close retry (writer:table.put#1 above); #4 is the re-embed's confirm (flair#2465) and #5 its post-commit verification (flair#2656); #6 is the class heritage; the optional handles read the write-lock store (flair#2950). #7/#9/#10/#14 read committed rows for the Memory PUT skill path, the composed PUT, the PATCH and the ordinary PUT; #8, #11 and #13 hand confirmCommittedRow the Memory PUT new row, the reindex re-PUT and the composed PUT: all only read committed rows.");

// ── Non-skill writers in other modules ──
add("MemoryFeed", ["alias-source:(databases as any).flair.Memory#1", "writer:writeBackCommittedRow#1", "writer:table.put#1"],
  "Non-skill feed write through the shared write-back helper (flair#2354); a skill-tagged feed write returns earlier through the skill version writer (FeedMemories.post's isSkillWrite branch).");
add("MemoryFeed", ["alias-source:(databases as any).flair.Memory#2", "alias-source:(databases as any).flair.Memory#3"],
  "Read-only: the table handle is handed to subscribeInProcess (resources/table-subscription-policy.ts), which calls only the table's subscribe() to read its changes.");
add("bm25-index-service", ["alias-source:(databases as any).flair.Memory#1"],
  "Read-only: the table handle is handed to subscribeInProcess (resources/table-subscription-policy.ts), which calls only the table's subscribe() to read its changes.");
add("MemoryMaintenance", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:(databases as any).flair.Memory.delete#1", "writer:(databases as any).flair.Memory.update#1"],
  "Maintenance (archive/expiry) — non-skill.");
add("MemoryMaintenance", ["writer:table.delete#1"],
  "A1': MemoryHostSource pointer cascade — a different table, never skill content.");

// ── The archived versions of a skill (RestoreSkill) ──
add("RestoreSkill", ["writer:memory().put#1"],
  "flair#3602: the versions of one archived skill, and closes of stored ones, in one transaction with the version record. checked() runs the SkillScan gate, the other skill checks and redaction on every archived version, not on a stored row that is only closed.");
add("RestoreSkill", ["alias-source:(databases as any).flair.Memory#1"],
  "Table handle for the reads, the lock store and the put classified above.");

// ── Physical removal (MemoryPurge) ──
add("MemoryPurge", ["writer:memory.delete#1"],
  "Physical-removal path: removes the named rows (and a skill row's lineage) through the raw table handle — a removal, not a skill write, so the post/put SkillScan gate does not apply.");
add("MemoryPurge", ["alias-source:(databases as any).flair?.Memory#1"],
  "Read handle (MemoryPurge reads each row and searches a skill lineage); its delete is the site classified above.");
add("MemoryReflect", ["writer:patchRecord#1"],
  "lastReflected stamp — non-skill.");
add("MemoryReindex", ["writer:writeBackCommittedRow#1"],
  "Admin-only reindex re-PUT through the shared write-back helper (flair#2354): re-writes the row it reads, not a new skill write.");
add("hit-tracking", [
  "writer:this.pending.delete#1",
  "writer:this.cache.delete#1",
  "writer:this.tails.delete#1",
  "writer:this.pending.delete#2",
  "writer:this.tables.stats.put#1",
  "writer:table.put#1",
  "writer:table.delete#1",
], "MemoryHitStat ledger and in-memory maps — not a Memory/skill writer.");
add("auth-middleware", ["writer:request.headers?.delete#1", "writer:request.headers?.delete#2"], "Removes a refused principal's Authorization and session Cookie headers from the request on public metadata (flair#2084): a Harper request header, not a Memory writer.");
add("auth-middleware", ["writer:writeBackCommittedRow#1"],
  "Auth bookkeeping (embedding backfill) — non-skill, through the shared write-back helper (flair#2354), under the id's per-id Memory write lock (flair#2478).");
add("usage-recording", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"],
  "usageCount increment and commit marker through the shared write-back helper (flair#2441), under the id's per-id Memory write lock (flair#2478 slice 3b) — non-skill.");
add("promotion-stamp", ["writer:writeBackCommittedRow#1"],
  "Promotion status stamp — non-skill, through the shared write-back helper (flair#2354).");
add("promotion-stamp", ["writer:table.update#1"],
  "Promotion status stamp in the manual promotion's own write transaction — an incremental update of only the verdict fields (flair#2478 slice 2) — non-skill.");
add("migrations/embedding-stamp", ["writer:table.update#1"],
  "Content-suffix migration embeds skillEmbedText(row) and stages an incremental update of only embedding/embeddingModel/updatedAt/embeddedContentHash (flair#2465); confirmation compares the whole committed row. The write runs under the id's per-id Memory write lock (flair#2478), and the committed row is read back before the release; a lock-bypassing change committed after confirmation and before commit is not seen by the confirmation.");
add("migrations/synthetic-test-migration", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1", "writer:writeBackCommittedRow#1"],
  "Migration backfill through the shared write-back helper — non-skill (flair#2354).");
add("migrations/visibility-backfill", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1", "writer:writeBackCommittedRow#1"],
  "Migration backfill through the shared write-back helper — non-skill (flair#2354).");

// ── Other tables (conservative sink enumeration false-positives) ──
add("migrations/graph-heal", ["writer:table.put#1"], "Graph-heal OrgEvent ledger.");
add("AgentSeed", ["writer:(databases as any).flair.Agent.put#1", "writer:(databases as any).flair.Soul.put#1"],
  "Other tables in the provisioning module, included by conservative sink enumeration.");
add("Federation", ["writer:(databases as any).flair.Instance.put#1", "writer:(databases as any).flair.PairingToken.put#1", "writer:(databases as any).flair.Peer.put#1", "writer:(databases as any).flair.Peer.put#2", "writer:(databases as any).flair.Peer.put#3", "writer:(databases as any).flair.SyncLog.put#1"],
  "Other tables in the federation module, included by conservative sink enumeration.");
add("Federation", ["writer:writeBackCommittedRow#1"],
  "Other table (Presence) — the Presence receipt branch (flair#2578 slice 1) hands the shared write-back helper the Presence table, so it never writes a Memory row.");
add("MemoryReflect", ["writer:(databases as any).flair.MemoryCandidate.put#1"],
  "Other table (MemoryCandidate), included by conservative sink enumeration.");
add("usage-recording", ["writer:(databases as any).flair.MemoryUsage.put#1"],
  "Other table (MemoryUsage), included by conservative sink enumeration.");

// ── Table aliases ──
add("skill-version-write", ["alias-source:(databases as any).flair?.Memory#1"],
  "Read-only alias (resolveSkillHead searches the live skill head).");
add("skill-version-write", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "Read-only primaryStore handle for the confirmation and compensation write locks (flair#2950). No write through this handle.");
add("AdminMemory", ["alias-source:(databases as any).flair.Memory#1"],
  "Read-only admin alias.");
add("Federation", ["alias-source:(databases as any).flair.Memory#1"],
  "Read-only alias (merge reads the source record).");
add("Federation", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "Read-only alias for the per-id write-lock store (flair#2478 slice 3c).");
add("MemoryReflect", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any).flair.Memory#2", "alias-source:(databases as any)?.flair?.Memory#1"],
  "Read-only aliases (reflect reads source memories; the lastReflected patch names its handle) and the per-id Memory write-lock handle (flair#2478).");
add("Memory", ["alias-source:(databases as any).flair.Memory#2"],
  "The derivedFrom lastReflected patchRecord's table handle (flair#2478) — a partial, non-skill stamp.");
add("MemoryFeed", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "The per-id Memory write-lock handle for the feed ingest and dedup repair; it performs no Memory row write (flair#2478).");
add("MemoryReindex", ["alias-source:(databases as any).flair.Memory#1"],
  "Read-only alias (reindex reads rows to re-embed).");
add("MemoryReindex", ["alias-source:(databases as any)?.flair?.Memory#1"],
  "Read-only alias for the per-id write-lock store (flair#2478 slice 3c).");
add("Memory", ["alias-source:(databases as any).flair.Memory#12"],
  "Read-only alias for the reindex post-commit confirmation (flair#2478 slice 3c).");
add("auth-middleware", ["alias-source:(databases as any).flair.Memory#1"],
  "Read-only alias (auth reads rows).");
add("promotion-stamp", ["alias-source:(databases as any).flair.Memory#1", "alias-source:(databases as any)?.flair?.Memory#1"],
  "The primary-store lock handle performs no Memory row write.");
add("hit-tracking", ["alias-source:(databases as any).flair?.Memory#1"],
  "Read-only seed of Memory.retrievalCount on first HitStat write.");
add("health", ["alias-source:db.flair?.Memory#1"],
  "Read-only alias (health check).");
add("migration-boot", ["alias-source:flair?.Memory#1"],
  "Read-only alias (migration boot).");
add("migrations/embedding-stamp", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  "Read-only migration adapter alias.");
add("migrations/graph-heal", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  "Read-only migration adapter alias.");
add("embedding-space-guard", ["alias-source:(databases as unknown as { flair: { Memory: MemoryTableLike } }).flair.Memory#1"],
  "Read-only alias — the vector-space guard scans distinct embeddingModel stamps (search only); no write through this handle.");
add("bm25-index-service", ["alias-source:(databases as any).flair?.Memory#1"],
  "Read-only boot probe — checks Memory.search is a function before the background index build. No write through this handle.");
add("Memory", ["alias-source:(databases as any).flair?.Memory#1"],
  "Read-only primaryStore handle for the dropped-removal evidence read (getEntry with uncachedRead); no write through this handle.");
add("Memory", ["alias-source:(databases as any).flair.Memory#15", "alias-source:(databases as any).flair.Memory#16"],
  "Read-only version handles for the DELETE pin's store reads and the post-commit replacement check; no write through these handles.");
add("Memory", ["alias-source:flair?.Memory#1"],
  "Read-only store handle for the DELETE snapshot and staged-write census; no write through this handle.");

test("every raw Memory write site has an explicit policy (no unscanned skill-writer)", () => {
  const sites = [...new Glob("resources/**/*.ts").scanSync(".")].flatMap(file => rawTableWriteSites(file, readFileSync(file, "utf8"), "Memory"));
  expect(sites.filter(site => !classified.has(site.key))).toEqual([]);
  expect([...classified.keys()].filter(key => !sites.some(site => site.key === key))).toEqual([]);
});

test("new direct, aliased, computed and helper mutation paths fail classification", () => {
  for (const source of [
    "databases.flair.Memory.put(row)",
    "const memory = databases.flair.Memory; memory.put(row)",
    "patchRecord(databases.flair.Memory, id, data)",
    'const db = databases.flair; db["Memory"].put(row)',
    "const { Memory: memory } = databases.flair; memory.put(id, row)",
    "const tables = { Memory: databases.flair.Memory }; tables[name].put(row)",
  ]) {
    const sites = rawTableWriteSites("resources/NewWriter.ts", source, "Memory");
    expect(sites.some(site => site.kind === "writer" && !classified.has(site.key))).toBe(true);
  }
  expect(rawTableWriteSites("example.ts", '// databases.flair.Memory.put(row)', "Memory")).toEqual([]);
});
