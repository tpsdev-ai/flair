import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { AUTHORITY_FIELDS, guardAuthorityFields, stripAuthorityFields } from "../../resources/authority-field-guard";
import { PROMOTION_BINDING_FIELDS, promotionContentHash } from "../../resources/promotion-binding";
import { writerHelperCalls } from "../helpers/raw-table-writers";

describe("workflow authority guard", () => {
  test("each authority field rejects creation, replacement and clearing", async () => {
    for (const field of AUTHORITY_FIELDS.Memory) {
      for (const value of ["forged", null, ""]) {
        expect((await guardAuthorityFields(() => undefined, { [field]: value }, "Memory"))?.status).toBe(403);
        expect((await guardAuthorityFields(() => ({ [field]: "stored" }), { [field]: value }, "Memory"))?.status).toBe(403);
      }
    }
  });
  test("metadata-only edits and same-content echoes keep the verdict", async () => {
    const stored = { content: "reviewed", promotionStatus: "approved", promotedAt: "2026-09-01", promotedBy: "reviewer" };
    const edit: Record<string, unknown> = { durability: "standard", archived: true };
    expect(await guardAuthorityFields(() => stored, edit, "Memory")).toBeNull();
    expect(edit).toMatchObject({ promotionStatus: "approved", promotedAt: "2026-09-01", promotedBy: "reviewer" });
    const echo = { ...stored };
    expect(await guardAuthorityFields(() => stored, echo, "Memory")).toBeNull();
    expect(echo.promotionStatus).toBe("approved");
  });
  test("a content change cannot keep an echoed or restored verdict", async () => {
    const stored = { content: "reviewed", promotionStatus: "approved", promotedAt: "2026-09-01", promotedBy: "reviewer" };
    const echoed: Record<string, unknown> = { content: "unreviewed claim", promotionStatus: "approved", promotedAt: "2026-09-01", promotedBy: "reviewer" };
    expect(await guardAuthorityFields(() => stored, echoed, "Memory")).toBeNull();
    expect(echoed.promotionStatus).toBeNull();
    expect(echoed.promotedAt).toBeNull();
    expect(echoed.promotedBy).toBeNull();
    const omitted: Record<string, unknown> = { content: "also unreviewed" };
    expect(await guardAuthorityFields(() => stored, omitted, "Memory")).toBeNull();
    expect(omitted.promotionStatus).toBeNull();
  });
  // flair#3584: a read shows an approval without a hash, or with the hash of
  // another text, as four nulls.
  const verdict = { content: "reviewed", promotionStatus: "approved", promotedAt: "2026-09-01", promotedBy: "reviewer" };
  const fourNulls = Object.fromEntries(PROMOTION_BINDING_FIELDS.map((field) => [field, null]));
  const unshown: Record<string, unknown>[] = [verdict, { ...verdict, promotionContentHash: promotionContentHash("before the edit") }];
  test("the four nulls a read shows for an approval that does not match its text count as not sent", async () => {
    for (const stored of unshown) {
      for (const content of [{}, { content: stored.content }]) {
        const echo: Record<string, unknown> = { ...content, ...fourNulls, archived: true };
        expect(await guardAuthorityFields(() => stored, echo, "Memory")).toBeNull();
        expect(echo).toEqual({ ...content, archived: true, ...Object.fromEntries(Object.entries(stored).filter(([field]) => field !== "content")) });
      }
      const rewritten: Record<string, unknown> = { ...fourNulls, content: "a new text" };
      expect(await guardAuthorityFields(() => stored, rewritten, "Memory")).toBeNull();
      expect(rewritten).toMatchObject({ content: "a new text", ...fourNulls });
    }
  });
  test("a part of the four nulls, or one other value among them, is still refused", async () => {
    for (const stored of unshown) {
      for (const field of PROMOTION_BINDING_FIELDS) {
        const { [field]: _omitted, ...part } = fourNulls;
        for (const body of [part, { ...fourNulls, [field]: "forged" }]) {
          expect((await guardAuthorityFields(() => stored, body, "Memory"))?.status, field).toBe(403);
        }
      }
    }
  });
  test("four nulls are refused where the read shows the approval, or shows none, and when the write-back marker differs", async () => {
    const shown = { ...verdict, promotionContentHash: promotionContentHash(verdict.content) };
    for (const stored of [shown, { content: "never approved" }, undefined]) {
      for (const text of [{}, { content: "a new text" }]) {
        expect((await guardAuthorityFields(() => stored, { ...fourNulls, ...text }, "Memory"))?.status).toBe(403);
      }
    }
    expect((await guardAuthorityFields(() => verdict, { ...fourNulls, writeBackWriteId: "forged" }, "Memory"))?.status).toBe(403);
  });
  test("a MemoryCandidate body keeps the fields it sends", async () => {
    const body: Record<string, unknown> = { ...fourNulls };
    expect(await guardAuthorityFields(() => verdict, body, "MemoryCandidate")).toBeNull();
    expect(body).toEqual(fourNulls);
  });
  test("a MemoryCandidate body carrying content keeps the recorded promoted-row identity", async () => {
    const stored = { claim: "distilled", promotedRowId: "row-1", promotedRowInstanceToken: "token-1" };
    const patch: Record<string, unknown> = { content: "an extra attribute" };
    expect(await guardAuthorityFields(() => stored, patch, "MemoryCandidate")).toBeNull();
    expect(patch).toMatchObject({ promotedRowId: "row-1", promotedRowInstanceToken: "token-1" });
    const put: Record<string, unknown> = { claim: "distilled", content: "another extra attribute" };
    expect(await guardAuthorityFields(() => stored, put, "MemoryCandidate")).toBeNull();
    expect(put).toMatchObject({ promotedRowId: "row-1", promotedRowInstanceToken: "token-1" });
  });
  test("write-back markers reject forgery and tolerate the stored echo", async () => {
    const stored = { content: "text", writeBackWriteId: "server-attempt" };
    expect((await guardAuthorityFields(() => stored, { writeBackWriteId: "forged" }, "Memory"))?.status).toBe(403);
    const echo = { ...stored };
    expect(await guardAuthorityFields(() => stored, echo, "Memory")).toBeNull();
    expect(echo.writeBackWriteId).toBe("server-attempt");
  });
  test("a failed stored-state read cannot authorize a write", async () => {
    await expect(guardAuthorityFields(() => { throw new Error("unavailable"); }, {}, "Memory")).rejects.toThrow("unavailable");
  });
  test("every registered authority column exists and all write verbs delegate", () => {
    const schema = readFileSync("schemas/memory.graphql", "utf8");
    for (const [table, fields] of Object.entries(AUTHORITY_FIELDS)) {
      const body = schema.match(new RegExp(`type ${table}\\s[^]*?\\{([^]*?)\\n\\}`))?.[1] ?? "";
      for (const field of fields) expect(body).toContain(`${field}:`);
      const source = readFileSync(`resources/${table}.ts`, "utf8");
      // MemoryCandidate's PUT and PATCH: the guard is in the helper that both return.
      const helper = source.match(/async function storeWhilePending\([^]*?\n}/)?.[0] ?? "";
      for (const verb of ["post", "put", "patch"]) {
        const method = source.match(new RegExp(`async ${verb}\\([^]*?(?=\\n  (?:async |//)|$)`))?.[0] ?? "";
        expect(method.includes("return storeWhilePending(") ? helper : method).toContain("guardAuthorityFields");
      }
    }
  });
  test("stripAuthorityFields drops every registered stamp and leaves the rest", () => {
    const row: Record<string, unknown> = { content: "keep", promotionStatus: "approved", promotedAt: "t", promotedBy: "r", writeBackWriteId: "attempt", durability: "standard" };
    stripAuthorityFields(row, "Memory");
    expect(row).toEqual({ content: "keep", durability: "standard" });
  });
});

// ── Raw-handle coverage gate (#1524 leftover / design §9.2) ─────────────────
//
// guardAuthorityFields sits on Memory.put/patch/post, not the raw table.
// FeedMemories shipped unguarded because this gate did not enumerate those
// other writers. Scope is derived from the tree: every direct .put/.update,
// patchRecord first-arg, and alias-source write against flair.Memory must be
// classified. Unclassified → red. Federation merge is federation-merge (not
// a strip site) so a promoted row still syncs.

const RESOURCES_DIR = join(import.meta.dir, "..", "..", "resources");
const REPO_ROOT = join(import.meta.dir, "..", "..");

type WriterVia = "direct-put" | "direct-update" | "patchRecord" | "alias-source" | "write-back";
type WriterKind = "strip" | "federation-merge" | "trusted-stamp" | "echo" | "seed" | "single-field" | "admin-restate";

interface RawMemoryWriter {
  file: string;
  line: number;
  via: WriterVia;
  excerpt: string;
}

const CLASSIFICATIONS: Array<{ file: string; via: WriterVia; needle: string; kind: WriterKind }> = [
  { file: "resources/MemoryFeed.ts", via: "write-back", needle: 'label: "MemoryFeed.ingest"', kind: "strip" },
  { file: "resources/MemoryFeed.ts", via: "alias-source", needle: "table.put(row, shared)", kind: "strip" },
  { file: "resources/MemoryFeed.ts", via: "direct-update", needle: "update(id, { expiresAt", kind: "echo" },
  // flair#2450: every synced table's merge runs through the write-back helper.
  { file: "resources/Federation.ts", via: "write-back", needle: "mergedData", kind: "federation-merge" },
  // flair#2578 slice 1: the Presence receipt branch's write-back — a federation
  // merge of a peer's Presence row (its table is always Presence).
  { file: "resources/Federation.ts", via: "write-back", needle: "mergePresenceReceipt(row", kind: "federation-merge" },
  // Its table is always MemoryCandidate; the needle is the authority guard on the row that the write replaces.
  { file: "resources/MemoryCandidate.ts", via: "write-back", needle: 'guardAuthorityFields(() => row, values, "MemoryCandidate")', kind: "echo" },
  { file: "resources/promotion-stamp.ts", via: "write-back", needle: 'label: "promotion-stamp"', kind: "trusted-stamp" },
  { file: "resources/promotion-stamp.ts", via: "alias-source", needle: "update(id, update, stagedContext)", kind: "trusted-stamp" },
  { file: "resources/Memory.ts", via: "direct-put", needle: "put(closed, c)", kind: "echo" },
  // Skill DELETE retry preserves the freshly read row's authority fields.
  { file: "resources/Memory.ts", via: "alias-source", needle: "table.put(closed, c)", kind: "echo" },
  // flair#2564: the grant-authorized close staged in the successor's transaction restates
  // the predecessor row with the close patch, like the owned close above.
  { file: "resources/Memory.ts", via: "direct-put", needle: "flair.Memory.put(closed, shared)", kind: "echo" },
  // The re-embed's field-only update: the vector, its model and updatedAt, the
  // hash of the text it embedded (flair#2465), plus a fresh instanceToken for a
  // legacy row that has none (flair#2478) — no authority field. The needle names
  // both the token spread and the hash call.
  { file: "resources/Memory.ts", via: "direct-update", needle: "update(id, reembedUpdate, owned)", kind: "echo" },
  { file: "resources/Memory.ts", via: "direct-put", needle: "flair.Memory.put(content, c)", kind: "trusted-stamp" },
  { file: "resources/Memory.ts", via: "direct-put", needle: "flair.Memory.put(rebuilt.row, c)", kind: "admin-restate" },
  { file: "resources/Memory.ts", via: "patchRecord", needle: "reflectPatch", kind: "single-field" },
  { file: "resources/MemoryMaintenance.ts", via: "direct-update", needle: "archivePatch, c", kind: "echo" },
  { file: "resources/usage-recording.ts", via: "write-back", needle: 'label: "usage-recording"', kind: "trusted-stamp" },
  { file: "resources/AgentSeed.ts", via: "direct-put", needle: "put(record, c)", kind: "seed" },
  { file: "resources/auth-middleware.ts", via: "write-back", needle: 'label: "backfillEmbedding"', kind: "single-field" },
  { file: "resources/MemoryReflect.ts", via: "patchRecord", needle: "reflectPatch", kind: "single-field" },
  { file: "resources/table-helpers.ts", via: "write-back", needle: 'label: opts.label ?? "patchRecord"', kind: "single-field" },
  { file: "resources/migrations/visibility-backfill.ts", via: "write-back", needle: 'label: "visibility-backfill"', kind: "echo" },
  { file: "resources/migrations/synthetic-test-migration.ts", via: "write-back", needle: 'label: "synthetic-test-migration"', kind: "echo" },
  { file: "resources/MemoryReindex.ts", via: "write-back", needle: "_reindex: true", kind: "admin-restate" },
  // Memory guards submitted authority fields; FeedMemories also strips successor stamps.
  { file: "resources/skill-version-write.ts", via: "direct-put", needle: "put(successor, shared)", kind: "trusted-stamp" },
  { file: "resources/skill-version-write.ts", via: "direct-put", needle: "put(closed, shared)", kind: "echo" },
];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) out.push(...walkTs(full));
    else if (name.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Blank comment content, keep newlines so reported lines stay real. */
function stripComments(text: string): string {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  return out.replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

function memoryGetterNames(stripped: string): Set<string> {
  const names = new Set<string>();
  for (const m of stripped.matchAll(/function\s+(\w+)\s*\([^)]*\)[\s\S]{0,240}?return\s+[^;\n]*\.flair\.Memory\b/g)) {
    names.add(m[1]);
  }
  for (const m of stripped.matchAll(/(\w+)\s*:\s*\(\)\s*=>\s*\w+\s*=\s*(\w+)/g)) {
    if (names.has(m[2])) names.add(m[1]);
  }
  return names;
}

function lastScopeStart(lines: string[], writeIdx: number): number {
  for (let i = writeIdx; i >= 0; i--) {
    if (/^\s*(export\s+)?(async\s+)?function\b/.test(lines[i])) return i;
    if (/^\s*(async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b|else\b|do\b)[A-Za-z_]\w*\s*\([^;]*\)\s*(?::\s*[^{=]+)?\{/.test(lines[i])) return i;
  }
  return 0;
}

function continued(lines: string[], start: number, extra = 4): string {
  return lines.slice(start, start + extra + 1).join("\n");
}

function rhsBindsMemory(rhs: string, getters: Set<string>, scope: string): boolean {
  if (/\.flair\.Memory\b/.test(rhs)) return true;
  for (const getter of getters) {
    if (new RegExp(`\\b${getter}\\s*\\(`).test(rhs)) return true;
  }
  if (/\btableMap\b/.test(rhs) && /Memory\s*:\s*[^,\n]*\.flair\.Memory\b/.test(scope)) return true;
  return false;
}

function aliasBindsMemory(name: string, lines: string[], writeIdx: number, getters: Set<string>): boolean {
  const start = lastScopeStart(lines, writeIdx);
  const scope = lines.slice(start, writeIdx + 1).join("\n");
  for (let i = writeIdx; i >= start; i--) {
    const assign = lines[i].match(new RegExp(`(?:const|let)\\s+${name}\\s*(?::[^=]+)?=\\s*(.+)`));
    if (assign) return rhsBindsMemory(continued(lines, i), getters, scope);
  }
  // Parameter binding: only the parameter's own type/default, never the
  // whole header/scope. An OrgEvent `table.put` next to a Memory getter
  // in the same file must not count as a Memory writer.
  const header = continued(lines, start, 6);
  const param = header.match(new RegExp(`\\b${name}\\s*(?::\\s*([^=),]+))?(?:\\s*=\\s*([^),]+))?`));
  if (param) {
    const binding = `${param[1] ?? ""} ${param[2] ?? ""}`;
    if (rhsBindsMemory(binding, getters, binding)) return true;
  }
  return false;
}

function enumerateRawMemoryWriters(extra: { file: string; text: string }[] = []): RawMemoryWriter[] {
  const writers: RawMemoryWriter[] = [];
  const seen = new Set<string>();
  const add = (w: RawMemoryWriter) => {
    const key = `${w.file}:${w.line}:${w.via}`;
    if (seen.has(key)) return;
    seen.add(key);
    writers.push(w);
  };
  const sources = [
    ...walkTs(RESOURCES_DIR).map((full) => ({ file: relative(REPO_ROOT, full).replaceAll("\\", "/"), text: readFileSync(full, "utf8") })),
    ...extra,
  ];
  for (const { file, text: raw } of sources) {
    const stripped = stripComments(raw);
    const rawLines = raw.split("\n");
    const lines = stripped.split("\n");
    const getters = memoryGetterNames(stripped);
    // flair#2354: every call of the shared write-back helper is a raw writer
    // keyed at the CALL SITE, however its table argument is expressed and
    // under whatever import or local alias it is called; a helper reference
    // the scan cannot follow to a call throws (writerHelperCalls). A new call
    // with no classification below fails the gate. An aliased patchRecord
    // call is added the same way when it names the Memory table.
    for (const call of writerHelperCalls(file, raw)) {
      const excerpt = call.call.getText().replace(/\s+/g, " ");
      if (call.helper === "writeBackCommittedRow") add({ file, line: call.line, via: "write-back", excerpt });
      else if (call.callee !== call.helper && /\.flair\.Memory\b/.test(excerpt)) add({ file, line: call.line, via: "patchRecord", excerpt });
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/\.flair\.Memory\.put\s*\(/.test(line)) {
        add({ file, line: i + 1, via: "direct-put", excerpt: rawLines[i]?.trim() ?? "" });
      }
      if (/\.flair\.Memory\.update\s*\(/.test(line)) {
        add({ file, line: i + 1, via: "direct-update", excerpt: rawLines[i]?.trim() ?? "" });
      }
      if (/patchRecord(?:Silent)?\s*\(/.test(line)) {
        const window = continued(lines, i, 5);
        if (/\.flair\.Memory\b/.test(window)) {
          add({ file, line: i + 1, via: "patchRecord", excerpt: rawLines.slice(i, i + 6).map((l) => l.trim()).join(" ") });
        }
      }
      for (const m of line.matchAll(/\b([A-Za-z_]\w*)\.(put|update)\s*\(/g)) {
        if (m[1] === "flair" || /\.flair\.Memory\./.test(line)) continue;
        if (!aliasBindsMemory(m[1], lines, i, getters)) continue;
        add({ file, line: i + 1, via: "alias-source", excerpt: rawLines[i]?.trim() ?? "" });
      }
    }
  }
  return writers.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function classify(writer: RawMemoryWriter) {
  return CLASSIFICATIONS.filter((c) => c.file === writer.file && c.via === writer.via && writer.excerpt.includes(c.needle));
}

describe("raw flair.Memory handle coverage", () => {
  const writers = enumerateRawMemoryWriters();

  test("the enumerator finds writers — a silent zero would make this gate vacuous", () => {
    expect(writers.length).toBeGreaterThan(5);
    expect(writers.some((w) => w.file === "resources/MemoryFeed.ts" && w.via === "write-back")).toBe(true);
    expect(writers.some((w) => w.file === "resources/Federation.ts" && w.via === "write-back" && w.excerpt.includes("mergedData"))).toBe(true);
  });

  test("every raw Memory writer is classified; unclassified goes red", () => {
    const unclassified = writers.filter((w) => classify(w).length === 0);
    expect(
      unclassified,
      `unclassified raw flair.Memory writers (this is the gate that would have caught FeedMemories): ${unclassified.map((w) => `${w.file}:${w.line} [${w.via}] ${w.excerpt}`).join(" | ")}`,
    ).toEqual([]);
  });

  test("every classification matches exactly one enumerated writer", () => {
    const stale: string[] = [];
    const dup: string[] = [];
    for (const c of CLASSIFICATIONS) {
      const matches = writers.filter((w) => w.file === c.file && w.via === c.via && w.excerpt.includes(c.needle));
      if (matches.length === 0) stale.push(`${c.file} [${c.via}] needle=${c.needle}`);
      if (matches.length > 1) dup.push(`${c.file} [${c.via}] needle=${c.needle} ×${matches.length}`);
    }
    expect(stale, `classification entries that match no writer: ${stale.join(" | ")}`).toEqual([]);
    expect(dup, `classification entries that match more than one writer: ${dup.join(" | ")}`).toEqual([]);
  });

  test("strip sites apply guard + unconditional strip; federation-merge does not strip", () => {
    for (const c of CLASSIFICATIONS.filter((x) => x.kind === "strip")) {
      expect(existsSync(join(REPO_ROOT, c.file)), c.file).toBe(true);
      const src = readFileSync(join(REPO_ROOT, c.file), "utf8");
      expect(src, `${c.file} is a strip site but does not call guardAuthorityFields`).toContain("guardAuthorityFields");
      expect(src, `${c.file} is a strip site but does not call stripAuthorityFields`).toContain("stripAuthorityFields");
    }
    for (const c of CLASSIFICATIONS.filter((x) => x.kind === "federation-merge")) {
      const src = readFileSync(join(REPO_ROOT, c.file), "utf8");
      expect(src, `${c.file} is federation-merge — stripping would drop a synced verdict`).not.toContain("stripAuthorityFields");
    }
  });

  test("FeedMemories is classified as a strip site; Federation merge is not", () => {
    const feed = CLASSIFICATIONS.find((c) => c.file === "resources/MemoryFeed.ts");
    const fed = CLASSIFICATIONS.find((c) => c.file === "resources/Federation.ts");
    expect(feed?.kind).toBe("strip");
    expect(fed?.kind).toBe("federation-merge");
  });

  test("hit-tracking writes lastRetrieved on MemoryHitStat, not Memory.patchRecord", () => {
    const src = readFileSync(join(REPO_ROOT, "resources/hit-tracking.ts"), "utf8");
    expect(src).toContain("lastRetrieved");
    expect(src).toContain("MemoryHitStat");
    expect(src).not.toMatch(/patchRecord\s*\(/);
    expect(writers.some((w) => w.file === "resources/hit-tracking.ts")).toBe(false);
    expect(writers.some((w) => w.file === "resources/SemanticSearch.ts")).toBe(false);
  });

  test("MemoryReindex raw re-PUT is admin-restate", () => {
    const reindex = CLASSIFICATIONS.find((c) => c.file === "resources/MemoryReindex.ts");
    expect(reindex?.kind).toBe("admin-restate");
    expect(reindex?.needle).toBe("_reindex: true");
  });

  test("graph-heal OrgEvent ledger put is not a Memory writer", () => {
    expect(writers.some((w) => w.file.includes("migrations/graph-heal"))).toBe(false);
  });
});

describe("the raw Memory writer inventory follows writer-helper aliases (flair#2354)", () => {
  const FIXTURE = "resources/zz-fixture-aliased-write-back.ts";
  const fixture = (lines: string[]) => [{ file: FIXTURE, text: lines.join("\n") }];
  const call = 'await wb((databases as any).flair.Memory, id, (row: any) => ({ write: { ...row } }), { label: "fixture-aliased" });';
  const fixtureWriters = (lines: string[]) => enumerateRawMemoryWriters(fixture(lines)).filter((w) => w.file === FIXTURE);

  test("an import-aliased write-back call is enumerated, unclassified", () => {
    const found = fixtureWriters([
      'import { databases } from "harper";',
      'import { writeBackCommittedRow as wb } from "./write-back.js";',
      "export async function fixture(id: string) {", `  ${call}`, "}",
    ]);
    expect(found.map((w) => w.via)).toEqual(["write-back"]);
    expect(classify(found[0])).toEqual([]);
  });

  test("a local alias of the write-back helper is enumerated, unclassified", () => {
    const found = fixtureWriters([
      'import { databases } from "harper";',
      'import { writeBackCommittedRow } from "./write-back.js";',
      "const wb = writeBackCommittedRow;",
      "export async function fixture(id: string) {", `  ${call}`, "}",
    ]);
    expect(found.map((w) => w.via)).toEqual(["write-back"]);
    expect(classify(found[0])).toEqual([]);
  });

  test("a helper reference the scan cannot follow to a call fails the inventory", () => {
    expect(() => enumerateRawMemoryWriters(fixture([
      'import { writeBackCommittedRow } from "./write-back.js";',
      "export const helpers = { run: writeBackCommittedRow };",
    ]))).toThrow("unresolved writer-helper reference");
  });
});
