/**
 * flair#3405 slice 2b — the search-trace returned-id recompute script.
 *
 * Only the matching search record comes from the real writer
 * (`resources/search-trace.ts`); the marker, malformed and query-file fixtures,
 * and the hand-edited copies of that record, are written by the test. The
 * real-Harper seam lives in test/integration/search-trace-3405.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectLineFiles, recomputeFiles } from "../../scripts/search-trace-recompute.mjs";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  _searchTracePathsForTests,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "search-trace-recompute.mjs");

let root: string;
let linePath: string;
let line: any;

const savedEnv: Record<string, string | undefined> = {
  ROOTPATH: process.env.ROOTPATH,
  FLAIR_SEARCH_TRACE: process.env.FLAIR_SEARCH_TRACE,
  FLAIR_SEARCH_TRACE_MAX_BYTES: process.env.FLAIR_SEARCH_TRACE_MAX_BYTES,
};

const SKIP_KEYS = [
  "skill",
  "abstained",
  "guarded",
  "unusable-flags",
  "unusable-limit",
  "unusable-fused",
  "unusable-returned",
  "unknown-path",
] as const;

type SkipKey = (typeof SKIP_KEYS)[number];

function skipCounts(overrides: Partial<Record<SkipKey, number>> = {}): Record<SkipKey, number> {
  const out = {} as Record<SkipKey, number>;
  for (const key of SKIP_KEYS) out[key] = overrides[key] ?? 0;
  return out;
}

function run(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

function summaryOf(result: ReturnType<typeof run>): any {
  const raw = (result.stdout ?? "").split("\n").find((l) => l.startsWith("SUMMARY "));
  expect(raw).toBeTruthy();
  return JSON.parse(raw!.slice("SUMMARY ".length));
}

function write(name: string, lines: unknown[]): string {
  return writeRaw(
    name,
    lines.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") + "\n",
  );
}

function writeRaw(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

function edited(overrides: Record<string, unknown>): any {
  return { ...line, ...overrides };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flair-recompute-"));
  process.env.ROOTPATH = root;
  process.env.FLAIR_SEARCH_TRACE = "1";
  delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
  writeFileSync(join(root, SEARCH_TRACE_MARKER), "");
  _resetSearchTraceForTests();

  const trace = startSearchTrace({
    path: "rest",
    agentId: "agent-a",
    q: "recompute query text",
    mode: "hybrid",
    filters: { limit: 2, tag: null },
  });
  expect(trace).not.toBeNull();
  trace!.captureLegs({
    vector: [{ id: "mem-vector", updatedAt: "2026-01-01T00:00:00.000Z" }],
    bm25: [
      { id: "mem-bm25-a", updatedAt: "2026-01-02T00:00:00.000Z" },
      { id: "mem-bm25-b", updatedAt: "2026-01-02T00:00:00.000Z" },
    ],
    fused: [
      { id: "fused-a", updatedAt: "2026-01-03T00:00:00.000Z" },
      { id: "fused-b", updatedAt: "2026-01-03T00:00:00.000Z" },
      { id: "fused-c", updatedAt: "2026-01-03T00:00:00.000Z" },
    ],
  });
  trace!.record({ returned: ["fused-a", "fused-b"], abstained: false, guarded: false });
  await _searchTraceFlushForTests();

  linePath = _searchTracePathsForTests().linePath;
  line = JSON.parse(readFileSync(linePath, "utf8").trim());
});

afterEach(() => {
  _resetSearchTraceForTests();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("flair#3405 — recompute returned ids from the fused leg", () => {
  test("a line from the real writer matches the derivation", () => {
    const result = run([linePath]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.compared).toBe(1);
    expect(counts.comparedByPath).toEqual({ mcp: 0, rest: 1 });
    expect(counts.mismatches).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("the CLI prints only the mismatching lines and an exact summary", () => {
    const marker = { schemaVersion: 1, kind: "dropped", dropped: 1 };
    const at = "2026-02-01T00:00:00.000Z";
    const base = { qh: "qh-3405-match", timestamp: at };
    const path = writeRaw(
      "exact.jsonl",
      [
        JSON.stringify(marker),
        JSON.stringify(edited({ ...base, path: "mcp" })),
        JSON.stringify(
          edited({ ...base, qh: "qh-3405-reorder", path: "mcp", returned: ["fused-b", "fused-a"] }),
        ),
        "",
        JSON.stringify(
          edited({ ...base, qh: "qh-3405-sub", path: "rest", returned: ["fused-a", "fused-x"] }),
        ),
        JSON.stringify(
          edited({ ...base, qh: "qh-3405-missing", path: "rest", returned: ["fused-a"] }),
        ),
      ].join("\n"),
    );
    const result = run([path]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      [
        `MISMATCH ${path}:3 qh=qh-3405-reorder timestamp=${at} path=mcp expected=["fused-a","fused-b"] returned=["fused-b","fused-a"]`,
        `MISMATCH ${path}:5 qh=qh-3405-sub timestamp=${at} path=rest expected=["fused-a","fused-b"] returned=["fused-a","fused-x"]`,
        `MISMATCH ${path}:6 qh=qh-3405-missing timestamp=${at} path=rest expected=["fused-a","fused-b"] returned=["fused-a"]`,
        'SUMMARY {"files":1,"lines":5,"unparseable":0,"markers":1,"compared":4,"mismatches":3,"skipped":{"skill":0,"abstained":0,"guarded":0,"unusable-flags":0,"unusable-limit":0,"unusable-fused":0,"unusable-returned":0,"unknown-path":0},"comparedByPath":{"mcp":2,"rest":2}}',
        "",
      ].join("\n"),
    );
  }, 60_000);

  test("a reordered returned list is reported with exit 1", () => {
    const path = write("reordered.jsonl", [edited({ returned: ["fused-b", "fused-a"] })]);
    const result = run([path]);
    expect(result.status).toBe(1);
    const counts = summaryOf(result);
    expect(counts.mismatches).toBe(1);
    expect(counts.compared).toBe(1);
    expect(result.stdout).toContain(`MISMATCH ${path}:1`);
    expect(result.stdout).toContain('expected=["fused-a","fused-b"]');
    expect(result.stdout).toContain('returned=["fused-b","fused-a"]');
  });

  test("an extra returned id is reported with exit 1", () => {
    const path = write("extra.jsonl", [
      edited({ returned: ["fused-a", "fused-b", "fused-c"] }),
    ]);
    const result = run([path]);
    expect(result.status).toBe(1);
    expect(summaryOf(result).mismatches).toBe(1);
    expect(result.stdout).toContain('returned=["fused-a","fused-b","fused-c"]');
  });

  test("a skill line is skipped by name and never reported", () => {
    const path = write("skill.jsonl", [edited({ path: "skill", returned: [] })]);
    const result = run([path]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.skipped.skill).toBe(1);
    expect(counts.compared).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("an abstained line is skipped by name and never reported", () => {
    const path = write("abstained.jsonl", [
      edited({ abstained: true, returned: [] }),
    ]);
    const result = run([path]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.skipped.abstained).toBe(1);
    expect(counts.compared).toBe(0);
    expect(counts.mismatches).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("a guarded line is skipped by name and never reported", () => {
    const path = write("guarded.jsonl", [edited({ guarded: true, returned: [] })]);
    const result = run([path]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.skipped.guarded).toBe(1);
    expect(counts.compared).toBe(0);
    expect(counts.mismatches).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("a marker line is counted and never compared", () => {
    const path = write("marker.jsonl", [
      { schemaVersion: 1, kind: "dropped", dropped: 2 },
      line,
    ]);
    const result = run([path]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.markers).toBe(1);
    expect(counts.compared).toBe(1);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("an unparseable line is counted and never compared", () => {
    const path = write("unparseable.jsonl", ['{"schemaVersion":1,'] );
    const result = run([path]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.unparseable).toBe(1);
    expect(counts.compared).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("each line the derivation cannot use is skipped by its exact reason", () => {
    const cases: Array<{
      label: string;
      patch: Record<string, unknown>;
      skipped: Partial<Record<SkipKey, number>>;
      compared: number;
    }> = [
      { label: "skill path", patch: { path: "skill", returned: [] }, skipped: { skill: 1 }, compared: 0 },
      { label: "unknown path", patch: { path: "other" }, skipped: { "unknown-path": 1 }, compared: 0 },
      { label: "abstained true", patch: { abstained: true, returned: [] }, skipped: { abstained: 1 }, compared: 0 },
      { label: "guarded true", patch: { guarded: true, returned: [] }, skipped: { guarded: 1 }, compared: 0 },
      { label: "flags missing", patch: { abstained: undefined, guarded: undefined }, skipped: { "unusable-flags": 1 }, compared: 0 },
      { label: "flags null", patch: { abstained: null, guarded: false }, skipped: { "unusable-flags": 1 }, compared: 0 },
      { label: "flags as a string", patch: { abstained: "true", guarded: false }, skipped: { "unusable-flags": 1 }, compared: 0 },
      { label: "limit missing", patch: { filters: { tag: null } }, skipped: { "unusable-limit": 1 }, compared: 0 },
      { label: "limit negative", patch: { filters: { limit: -1 } }, skipped: { "unusable-limit": 1 }, compared: 0 },
      { label: "limit fractional", patch: { filters: { limit: 1.5 } }, skipped: { "unusable-limit": 1 }, compared: 0 },
      { label: "limit as a string", patch: { filters: { limit: "2" } }, skipped: { "unusable-limit": 1 }, compared: 0 },
      { label: "fused missing", patch: { legs: { vector: [], bm25: [] } }, skipped: { "unusable-fused": 1 }, compared: 0 },
      { label: "fused not an array", patch: { legs: { fused: "fused-a" } }, skipped: { "unusable-fused": 1 }, compared: 0 },
      { label: "fused entry without a string id", patch: { legs: { fused: [{ id: 3 }] } }, skipped: { "unusable-fused": 1 }, compared: 0 },
      { label: "returned missing", patch: { returned: undefined }, skipped: { "unusable-returned": 1 }, compared: 0 },
      { label: "returned not an array", patch: { returned: "fused-a" }, skipped: { "unusable-returned": 1 }, compared: 0 },
      { label: "returned entry not a string", patch: { returned: ["fused-a", 7] }, skipped: { "unusable-returned": 1 }, compared: 0 },
      { label: "limit 0 with an empty returned list", patch: { filters: { limit: 0 }, returned: [] }, skipped: {}, compared: 1 },
    ];
    for (const [index, item] of cases.entries()) {
      const path = writeRaw(`case-${index}.jsonl`, JSON.stringify(edited(item.patch)) + "\n");
      const { counts, mismatches } = recomputeFiles([path]);
      expect({ label: item.label, lines: counts.lines, compared: counts.compared, skipped: counts.skipped }).toEqual({
        label: item.label,
        lines: 1,
        compared: item.compared,
        skipped: skipCounts(item.skipped),
      });
      expect(mismatches).toEqual([]);
    }
  }, 60_000);

  test("every line survives a pipe whose reader starts late", () => {
    const records = [];
    for (let index = 0; index < 20_000; index += 1) {
      records.push(
        JSON.stringify(
          edited({
            qh: `qh-${index}`,
            timestamp: "2026-01-01T00:00:00.000Z",
            returned: ["fused-b", "fused-a"],
          }),
        ),
      );
    }
    const path = writeRaw("late-reader.jsonl", records.join("\n") + "\n");
    const result = spawnSync(
      "sh",
      ["-c", '{ node "$FLAIR_TEST_SCRIPT" "$FLAIR_TEST_FILE"; echo "STATUS $?" >&2; } | { sleep 1; cat; }'],
      {
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 256 * 1024 * 1024,
        env: {
          ...process.env,
          FLAIR_TEST_SCRIPT: SCRIPT,
          FLAIR_TEST_FILE: path,
          FLAIR_TEST_ALLOW_BUN_HARPER: "pipe the recompute script through a late reader",
        },
      },
    );
    expect(result.stderr).toBe("STATUS 1\n");
    const out = (result.stdout ?? "").split("\n").filter((row) => row.length > 0);
    expect(out.length).toBe(20_001);
    expect(out.filter((row) => row.startsWith("MISMATCH ")).length).toBe(20_000);
    expect(out.at(-1)!.startsWith("SUMMARY ")).toBe(true);
    expect(out.at(-1)!).toContain('"mismatches":20000');
  }, 240_000);

  test("each input error exits 2, names the problem and prints no summary", () => {
    const cases: Array<{ label: string; args: () => string[]; stderr: string }> = [
      { label: "no arguments", args: () => [], stderr: "usage: node scripts/search-trace-recompute.mjs" },
      {
        label: "a directory holding no line files",
        args: () => {
          mkdirSync(join(root, "empty-dir"));
          return [join(root, "empty-dir")];
        },
        stderr: "no line files in the given input",
      },
      {
        label: "a valid line file plus a path that does not exist",
        args: () => [linePath, join(root, "missing-3405.jsonl")],
        stderr: "missing-3405.jsonl",
      },
      {
        label: "a symbolic link argument",
        args: () => {
          const link = join(root, "linked.jsonl");
          symlinkSync(linePath, link);
          return [link];
        },
        stderr: "symbolic link, name the file itself",
      },
      {
        label: "a fifo argument",
        args: () => {
          const fifo = join(root, "fifo.jsonl");
          spawnSync("mkfifo", [fifo], { timeout: 10_000 });
          return [fifo];
        },
        stderr: "not a regular file",
      },
      {
        label: "a line file holding only whitespace",
        args: () => [writeRaw("whitespace.jsonl", " \n\t\n")],
        stderr: "empty input: the line files hold no records",
      },
      {
        label: "a regular file that is not a line file",
        args: () => [writeRaw("hmac-key", "not-json\n")],
        stderr: "not a line file",
      },
    ];
    for (const item of cases) {
      const result = run(item.args());
      expect({ label: item.label, status: result.status }).toEqual({ label: item.label, status: 2 });
      expect(result.stderr).toContain(item.stderr);
      expect(result.stdout).not.toContain("SUMMARY");
    }
  }, 120_000);

  test("selection takes regular files by lower-cased name and refuses a link argument", () => {
    const dir = join(root, "selection");
    mkdirSync(dir);
    writeFileSync(join(dir, "b.query.jsonl"), JSON.stringify({ qh: "x", text: "query" }) + "\n");
    writeFileSync(join(dir, "C.QUERY.JSONL"), JSON.stringify({ qh: "y", text: "query" }) + "\n");
    symlinkSync("b.query.jsonl", join(dir, "a.jsonl"));
    mkdirSync(join(dir, "d.jsonl"));
    writeFileSync(join(dir, "e.jsonl"), JSON.stringify(line) + "\n");
    writeFileSync(join(dir, "F.JSONL"), JSON.stringify(line) + "\n");

    const selected = collectLineFiles([dir]);
    expect(selected.files).toEqual([join(dir, "F.JSONL"), join(dir, "e.jsonl")]);
    expect(selected.errors).toEqual([]);

    const link = join(root, "argument-link.jsonl");
    symlinkSync(join(dir, "e.jsonl"), link);
    const refused = collectLineFiles([link]);
    expect(refused.files).toEqual([]);
    expect(refused.errors).toHaveLength(1);
    expect(refused.errors[0].endsWith(`${link}: symbolic link, name the file itself`)).toBe(true);
  });

  test("a query file is not selected, from a directory or by name, and its text is not printed", () => {
    const marker = "DISTINCTIVE-QUERY-TEXT-3405";
    const dir = join(root, "with-query");
    mkdirSync(dir);
    writeFileSync(join(dir, "line.jsonl"), JSON.stringify(line) + "\n");
    writeFileSync(join(dir, "line.query.jsonl"), JSON.stringify({ qh: "x", text: marker }) + "\n");

    const result = run([dir]);
    expect(result.status).toBe(0);
    expect(summaryOf(result).compared).toBe(1);
    expect(result.stdout).not.toContain(marker);
    expect(result.stderr).not.toContain(marker);

    const explicit = run([join(dir, "line.query.jsonl")]);
    expect(explicit.status).toBe(2);
    expect(explicit.stderr).toContain("refusing to read a query file");
    expect(explicit.stdout).not.toContain(marker);
    expect(explicit.stderr).not.toContain(marker);
  });
});
