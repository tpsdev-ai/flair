/**
 * memory-visibility-writer-coverage.test.ts — each file's reported raw Memory
 * write sites are classified against the create-visibility rule.
 *
 * A raw-table write that CREATES a Memory row bypasses Memory.post()/put() and
 * patch(), so it applies the create-visibility stamp itself or is classified
 * KNOWN_GAP; raw updates and deletes of existing rows are NON_CREATE. This
 * inventory scans every resource source with `rawTableWriteSites(file, src,
 * "Memory")`: the helper reports a file's Memory handles (direct, aliased,
 * destructured or element access) and its conservative writer sinks —
 * put/update/patch/delete, patchRecord/patchRecordSilent and
 * writeBackCommittedRow — including a writer-helper call it can follow to the
 * call site. A writeBackCommittedRow call is counted at its call site; the scan
 * does not resolve the table argument, so a call in a file that also references
 * Memory is counted whatever table it is handed.
 *
 * The guarantee is a PER-FILE classified count: each file's reported sites
 * must have reviewed entries whose counts sum to that file's total. An added
 * and a removed site in one file can cancel, so the count is a tripwire, not a
 * proof of each call.
 *
 * What this cannot see: writes through Harper's operations API (`:9925`), MQTT
 * writes, a handle that escapes the file (a caller-supplied table, a table map,
 * a returned handle), and a write performed inside another helper — for
 * example, `resources/MemoryReflect.ts` asks `patchRecord` to update an
 * existing row through `resources/table-helpers.ts`, and the scan records only
 * the call.
 */
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { rawTableWriteSites } from "../helpers/raw-table-writers";

type Classification = "STAMPS" | "INHERITS" | "NON_CREATE" | "EXEMPT" | "KNOWN_GAP" | "DELEGATED" | "TABLE_HANDLE" | "OTHER_TABLE";

/**
 * STAMPS: the create path applies the create-visibility rule itself.
 * INHERITS: the row's visibility comes from a predecessor the caller resolves.
 * NON_CREATE: the row must already exist (update, delete, merge, counter).
 * EXEMPT: the test-only synthetic migration's write-back and the visibility
 *   backfill's own write-back, which stamps existing rows.
 * KNOWN_GAP: a raw create path that does not apply the rule. No entry has
 *   this classification: the skill successor builder and the federation
 *   receive create path both stamp the rows they create.
 * DELEGATED: the write runs through Memory.post()/put(), which applies the
 *   create-visibility rule.
 * TABLE_HANDLE: a Memory table handle the scan reports where it is taken (a
 *   read, lock or alias handle); the writes made through it in this file are
 *   classified under their own entries.
 * OTHER_TABLE: a write on another table (or an in-memory map) in a file that
 *   also references Memory, included by the conservative sink enumeration.
 */
type PolicyEntry = { count: number; classification: Classification; note: string };
const POLICY: Record<string, PolicyEntry[]> = {
  "resources/AdminMemory.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "read-only admin alias" },
  ],
  "resources/AgentSeed.ts": [
    { count: 1, classification: "STAMPS", note: "POST /AgentSeed raw starter-Memory create" },
    { count: 2, classification: "OTHER_TABLE", note: "Agent and Soul starter-row writes in the same module" },
  ],
  "resources/AutoPromoteCandidates.ts": [
    { count: 1, classification: "DELEGATED", note: "promoted Memory row written through Memory.put()" },
    { count: 2, classification: "OTHER_TABLE", note: "MemoryCandidate identity and status writes" },
  ],
  "resources/Federation.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "Memory handles for the sync merge and the lock store" },
    { count: 7, classification: "OTHER_TABLE", note: "Instance, PairingToken, Peer and SyncLog control-table writes, and the Presence receipt merge write-back" },
    { count: 1, classification: "STAMPS", note: "FederationSync Memory receive create" },
  ],
  "resources/Memory.ts": [
    { count: 19, classification: "TABLE_HANDLE", note: "committed-row, per-id lock and confirmation handles, the dropped-removal evidence read, and the DELETE pin's store reads and staged-write census" },
    { count: 4, classification: "STAMPS", note: "cls.create, post() fallback, put() main persist and the row-creating patch()" },
    { count: 7, classification: "NON_CREATE", note: "supersede/granted/skill closes, re-embed, reindex re-PUT and delete" },
  ],
  "resources/MemoryArchive.ts": [
    { count: 1, classification: "DELEGATED", note: "existing row written through Memory.put()" },
  ],
  "resources/MemoryFeed.ts": [
    { count: 4, classification: "TABLE_HANDLE", note: "table handles for the write-back, dedup repair and subscription" },
    { count: 2, classification: "STAMPS", note: "POST /FeedMemories create/update through the shared write-back helper and its raw put" },
    { count: 1, classification: "NON_CREATE", note: "dedup ephemeral-expiry update" },
  ],
  "resources/MemoryMaintenance.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "Memory and lock handles for archive/expiry" },
    { count: 2, classification: "NON_CREATE", note: "expire/archive updates and delete of existing rows" },
    { count: 1, classification: "OTHER_TABLE", note: "MemoryHostSource pointer cascade delete" },
  ],
  "resources/MemoryPurge.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "table handle for the purge target and its lineage" },
    { count: 1, classification: "NON_CREATE", note: "physical removal of named rows" },
  ],
  "resources/MemoryReflect.ts": [
    { count: 3, classification: "TABLE_HANDLE", note: "source-row reads, the lock handle and the lastReflected patch handle" },
    { count: 1, classification: "NON_CREATE", note: "lastReflected stamp through patchRecord" },
    { count: 1, classification: "OTHER_TABLE", note: "MemoryCandidate draft write" },
  ],
  "resources/MemoryReindex.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "reindex row handle and the lock handle" },
    { count: 1, classification: "NON_CREATE", note: "admin reindex re-PUT of an existing row" },
  ],
  "resources/RestoreSkill.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "table handle for the reads, the lock store and the put" },
    { count: 1, classification: "STAMPS", note: "POST /RestoreSkill archived versions (stampCreateVisibility) and closes of stored ones" },
  ],
  "resources/auth-middleware.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "table handle for the embedding backfill" },
    { count: 1, classification: "NON_CREATE", note: "embedding backfill update write-back" },
    { count: 2, classification: "OTHER_TABLE", note: "a refused principal's Authorization and Cookie request headers removed on public metadata (flair#2084), not a Memory write" },
  ],
  "resources/bm25-index-service.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "Memory handle handed to the in-process subscription reader" },
  ],
  "resources/embedding-space-guard.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "vector-space scan alias" },
  ],
  "resources/health.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "health-check alias" },
  ],
  "resources/hit-tracking.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "retrievalCount seed read" },
    { count: 7, classification: "OTHER_TABLE", note: "MemoryHitStat ledger and in-memory maps" },
  ],
  "resources/migration-boot.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "migration-boot alias" },
  ],
  "resources/migrations/embedding-stamp.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "migration adapter alias" },
    { count: 1, classification: "NON_CREATE", note: "incremental embedding update of an existing row" },
  ],
  "resources/migrations/graph-heal.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "migration adapter alias" },
    { count: 1, classification: "OTHER_TABLE", note: "OrgEvent ledger write" },
  ],
  "resources/migrations/synthetic-test-migration.ts": [
    { count: 1, classification: "TABLE_HANDLE", note: "test-only migration adapter alias" },
    { count: 1, classification: "EXEMPT", note: "test-only migration write-back" },
  ],
  "resources/migrations/visibility-backfill.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "visibility backfill aliases" },
    { count: 1, classification: "EXEMPT", note: "visibility backfill write-back" },
  ],
  "resources/promotion-stamp.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "promotion row handle and the primary-store lock handle" },
    { count: 2, classification: "NON_CREATE", note: "promotion verdict update and write-back on an existing row" },
  ],
  "resources/skill-version-write.ts": [
    { count: 3, classification: "TABLE_HANDLE", note: "skill head and lock handles" },
    { count: 1, classification: "STAMPS", note: "successor row through buildSkillSuccessorRow" },
    { count: 1, classification: "NON_CREATE", note: "predecessor close writes an existing row" },
    { count: 1, classification: "NON_CREATE", note: "close re-apply from a fresh committed read" },
  ],
  "resources/usage-recording.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "usage-counter row and lock handles" },
    { count: 1, classification: "NON_CREATE", note: "usage counter on an existing row" },
    { count: 1, classification: "OTHER_TABLE", note: "MemoryUsage ledger write" },
  ],
  "resources/write-journal.ts": [
    { count: 2, classification: "TABLE_HANDLE", note: "primary-store and lock-store handles" },
    { count: 2, classification: "OTHER_TABLE", note: "in-memory journal bookkeeping" },
  ],
};

/** Every resource source's rawTableWriteSites count for the Memory table. */
function enumerateAll(): Map<string, number> {
  const all = new Map<string, number>();
  for (const file of [...new Glob("resources/**/*.ts").scanSync(".")]) {
    const count = rawTableWriteSites(file, readFileSync(file, "utf8"), "Memory").length;
    if (count > 0) all.set(file, count);
  }
  return all;
}

test("the detector finds a same-file alias Memory put (self-proof)", () => {
  const source = [
    "async function leak(id) {",
    "  const table = (databases as any).flair.Memory;",
    "  await table.put({ id });",
    "}",
  ].join("\n");
  const sites = rawTableWriteSites("resources/__synthetic__.ts", source, "Memory");
  expect(sites.some((site) => site.kind === "writer" && site.expression === "table.put")).toBe(true);
});

test("each file's reported raw Memory write sites have a reviewed policy entry with the expected per-file count", () => {
  const detected = enumerateAll();
  const undetectedInPolicy: string[] = [];
  const countMismatch: string[] = [];
  for (const [file, count] of detected) {
    const entries = POLICY[file];
    const expected = entries ? entries.reduce((n, entry) => n + entry.count, 0) : 0;
    if (!entries) undetectedInPolicy.push(`${file} (x${count})`);
    else if (expected !== count) countMismatch.push(`${file}: policy ${expected}, detected ${count}`);
  }
  const stale = Object.keys(POLICY).filter((file) => !detected.has(file));
  expect({ undetectedInPolicy, countMismatch, stale }).toEqual({ undetectedInPolicy: [], countMismatch: [], stale: [] });
});

test("every STAMPS file calls stampCreateVisibility", () => {
  const missing = Object.entries(POLICY)
    .filter(([, entries]) => entries.some((entry) => entry.classification === "STAMPS"))
    .filter(([file]) => !readFileSync(file, "utf8").includes("stampCreateVisibility("))
    .map(([file]) => file);
  expect(missing).toEqual([]);
});
