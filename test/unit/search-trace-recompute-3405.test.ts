/**
 * flair#3405 slice 2b — the search-trace returned-id recompute script.
 *
 * Only the matching search record comes from the real writer
 * (`resources/search-trace.ts`); the marker, malformed and query-file fixtures,
 * and the hand-edited copies of that record, are written by the test. The
 * real-Harper seam lives in test/integration/search-trace-3405.test.ts.
 * File-read and directory-listing failures run the CLI under Node with a
 * preload that makes one `readFileSync` or `readdirSync` call fail with `EIO`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { collectLineFiles, recomputeFiles } from "../../scripts/search-trace-recompute.mjs";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  _searchTracePathsForTests,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";
import { nodeBin } from "../helpers/node-runtime.ts";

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

/**
 * A Node preload: logs each `readFileSync`/`readdirSync` call for a path under
 * FLAIR_TEST_FS_DIR to FLAIR_TEST_FS_LOG, and makes FLAIR_TEST_FS_CALL fail
 * with `EIO` for FLAIR_TEST_FS_PATH.
 */
const FAILING_FS_PRELOAD = `const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { FLAIR_TEST_FS_DIR: dir, FLAIR_TEST_FS_LOG: log, FLAIR_TEST_FS_CALL: failCall, FLAIR_TEST_FS_PATH: failPath } = process.env;
for (const call of ["readFileSync", "readdirSync"]) {
  const original = fs[call];
  fs[call] = function (path, ...rest) {
    if (typeof path === "string" && path.startsWith(dir)) fs.appendFileSync(log, call + " " + path + "\\n");
    if (call === failCall && path === failPath) {
      const error = new Error(call + " failed: " + path);
      error.code = "EIO";
      throw error;
    }
    return original.call(this, path, ...rest);
  };
}
syncBuiltinESMExports();
`;

/** Run the CLI under Node with one fs call failing; `calls` lists the logged calls in order. */
function runWithFailingCall(call: "readFileSync" | "readdirSync", failPath: string, dir: string, args: string[]) {
  const preload = join(root, "failing-fs.cjs");
  const log = join(root, "fs-calls.log");
  writeFileSync(preload, FAILING_FS_PRELOAD);
  writeFileSync(log, "");
  const result = spawnSync(nodeBin(), ["--require", preload, SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      FLAIR_TEST_FS_DIR: dir + sep,
      FLAIR_TEST_FS_LOG: log,
      FLAIR_TEST_FS_CALL: call,
      FLAIR_TEST_FS_PATH: failPath,
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter((row) => row.length > 0);
  return { result, calls };
}

type SkipCase = { label: string; patch: Record<string, unknown>; reason: SkipKey };

/** Check the skip counts, comparison count and mismatch list for each case. */
function expectSkippedOnlyAs(cases: SkipCase[]) {
  for (const [index, item] of cases.entries()) {
    const path = writeRaw(`only-${index}.jsonl`, JSON.stringify(edited(item.patch)) + "\n");
    const { counts, mismatches } = recomputeFiles([path]);
    expect({ label: item.label, lines: counts.lines, compared: counts.compared, skipped: counts.skipped }).toEqual({
      label: item.label,
      lines: 1,
      compared: 0,
      skipped: skipCounts({ [item.reason]: 1 }),
    });
    expect(mismatches).toEqual([]);
  }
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

  test("a line with one flag missing, null or a string and the other false is skipped as unusable-flags", () => {
    const cases: SkipCase[] = [];
    for (const [flag, other] of [["abstained", "guarded"], ["guarded", "abstained"]] as const) {
      for (const [form, value] of [["missing", undefined], ["null", null], ['"true"', "true"], ['"false"', "false"]] as const) {
        cases.push({
          label: `${flag} ${form}, ${other} false`,
          patch: { [flag]: value, [other]: false, returned: ["fused-b", "fused-a"] },
          reason: "unusable-flags",
        });
      }
    }
    expectSkippedOnlyAs(cases);
  });

  test("overlapping skip conditions select the expected reasons and a dropped marker is counted", () => {
    const unusable = { filters: { limit: -1 }, legs: { fused: "fused-a" }, returned: null };
    expectSkippedOnlyAs([
      { label: "skill path, both flags true, every later field unusable", patch: { ...unusable, path: "skill", abstained: true, guarded: true }, reason: "skill" },
      { label: "skill path, malformed flags", patch: { ...unusable, path: "skill", abstained: null, guarded: "true" }, reason: "skill" },
      { label: "unknown path, both flags true, every later field unusable", patch: { ...unusable, path: "other", abstained: true, guarded: true }, reason: "unknown-path" },
      { label: "unknown path, malformed flags", patch: { ...unusable, path: "other", abstained: null, guarded: "true" }, reason: "unknown-path" },
      { label: "both flags true", patch: { ...unusable, abstained: true, guarded: true }, reason: "abstained" },
      { label: "abstained true, guarded null", patch: { ...unusable, abstained: true, guarded: null }, reason: "abstained" },
      { label: "guarded true, abstained null", patch: { ...unusable, abstained: null, guarded: true }, reason: "guarded" },
      { label: "abstained a string, unusable limit", patch: { ...unusable, abstained: "false", guarded: false }, reason: "unusable-flags" },
      { label: "guarded missing, unusable limit", patch: { ...unusable, abstained: false, guarded: undefined }, reason: "unusable-flags" },
      { label: "limit fractional, fused not an array, returned null", patch: { ...unusable, filters: { limit: 1.5 } }, reason: "unusable-limit" },
      { label: "fused entry without a string id, returned entry not a string", patch: { legs: { fused: [{ id: 3 }] }, returned: ["fused-a", 7] }, reason: "unusable-fused" },
    ]);

    const markerPath = write("kind.jsonl", [edited({ kind: "dropped", returned: ["fused-b", "fused-a"] })]);
    const { counts, mismatches } = recomputeFiles([markerPath]);
    expect({ lines: counts.lines, markers: counts.markers, compared: counts.compared, skipped: counts.skipped }).toEqual({
      lines: 1,
      markers: 1,
      compared: 0,
      skipped: skipCounts(),
    });
    expect(mismatches).toEqual([]);
  });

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
        label: "a mismatching line file plus a path that does not exist",
        args: () => [
          write("mismatching.jsonl", [edited({ returned: ["fused-b", "fused-a"] })]),
          join(root, "missing-after-mismatch.jsonl"),
        ],
        stderr: "missing-after-mismatch.jsonl",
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

  test("a file that cannot be read exits 2, names it, leaves standard output empty and reads no later file", () => {
    const dir = join(root, "read-failure");
    mkdirSync(dir);
    const first = join(dir, "a.jsonl");
    const failing = join(dir, "b.jsonl");
    const later = join(dir, "c.jsonl");
    writeFileSync(first, JSON.stringify(edited({ returned: ["fused-b", "fused-a"] })) + "\n");
    writeFileSync(failing, JSON.stringify(line) + "\n");
    writeFileSync(later, JSON.stringify(line) + "\n");

    for (const args of [[first, failing, later], [dir]]) {
      const { result, calls } = runWithFailingCall("readFileSync", failing, dir, args);
      expect({ args, status: result.status }).toEqual({ args, status: 2 });
      expect(result.stderr).toBe(`search-trace-recompute: ${failing}: EIO\n`);
      expect(result.stdout).toBe("");
      expect(calls).toEqual([`readFileSync ${first}`, `readFileSync ${failing}`]);
    }
  }, 60_000);

  test("a directory that cannot be listed exits 2, names it, leaves standard output empty and reads no file", () => {
    const dir = join(root, "listing-failure");
    const listing = join(dir, "traces");
    mkdirSync(listing, { recursive: true });
    const first = join(dir, "a.jsonl");
    const later = join(dir, "c.jsonl");
    writeFileSync(first, JSON.stringify(edited({ returned: ["fused-b", "fused-a"] })) + "\n");
    writeFileSync(join(listing, "b.jsonl"), JSON.stringify(line) + "\n");
    writeFileSync(later, JSON.stringify(line) + "\n");

    const { result, calls } = runWithFailingCall("readdirSync", listing, dir, [first, listing, later]);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe(`search-trace-recompute: ${listing}: EIO\n`);
    expect(result.stdout).toBe("");
    expect(calls).toEqual([`readdirSync ${listing}`]);
  }, 60_000);

  test("recomputeFiles stops at the first file it cannot read and returns that error", () => {
    const missing = join(root, "missing-read.jsonl");
    const second = write("second.jsonl", [edited({ returned: ["fused-b", "fused-a"] })]);
    const { counts, mismatches, error } = recomputeFiles([linePath, missing, second]);
    expect(error).toBe(`${missing}: ENOENT`);
    expect({ lines: counts.lines, compared: counts.compared, mismatches: counts.mismatches }).toEqual({
      lines: 1,
      compared: 1,
      mismatches: 0,
    });
    expect(mismatches).toEqual([]);
  });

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

  test("explicit file arguments are matched by lower-cased name: F.JSONL is compared, C.QUERY.JSONL and C.QUERY.jsonl are refused", () => {
    const upper = join(root, "upper");
    const mixed = join(root, "mixed");
    mkdirSync(upper);
    mkdirSync(mixed);
    const lineFile = join(upper, "F.JSONL");
    writeFileSync(lineFile, JSON.stringify(line) + "\n");

    const accepted = run([lineFile]);
    expect(accepted.status).toBe(0);
    const counts = summaryOf(accepted);
    expect({ files: counts.files, lines: counts.lines, compared: counts.compared }).toEqual({
      files: 1,
      lines: 1,
      compared: 1,
    });

    for (const queryFile of [join(upper, "C.QUERY.JSONL"), join(mixed, "C.QUERY.jsonl")]) {
      writeFileSync(queryFile, JSON.stringify({ qh: "x", text: "query" }) + "\n");
      const refused = run([queryFile]);
      expect({ queryFile, status: refused.status }).toEqual({ queryFile, status: 2 });
      expect(refused.stderr).toBe(`search-trace-recompute: ${queryFile}: refusing to read a query file\n`);
      expect(refused.stdout).toBe("");
    }
  }, 60_000);

  test("a query file is not selected, from a directory or by name, and its text is not printed", () => {
    const marker = "DISTINCTIVE-QUERY-TEXT-3405";
    const dir = join(root, "with-query");
    mkdirSync(dir);
    writeFileSync(join(dir, "line.jsonl"), JSON.stringify(line) + "\n");
    writeFileSync(join(dir, "line.query.jsonl"), JSON.stringify({ qh: "x", text: marker }) + "\n");

    const result = run([dir]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect({ files: counts.files, lines: counts.lines, compared: counts.compared }).toEqual({
      files: 1,
      lines: 1,
      compared: 1,
    });
    expect(result.stdout).not.toContain(marker);
    expect(result.stderr).not.toContain(marker);

    const explicit = run([join(dir, "line.query.jsonl")]);
    expect(explicit.status).toBe(2);
    expect(explicit.stderr).toContain("refusing to read a query file");
    expect(explicit.stdout).not.toContain(marker);
    expect(explicit.stderr).not.toContain(marker);
  });

  test("a matching and a mismatching file together report every mismatch with its own file and line, from a directory or by name", () => {
    const dir = join(root, "two-files");
    mkdirSync(dir);
    const at = "2026-02-01T00:00:00.000Z";
    const first = join(dir, "a.jsonl");
    const second = join(dir, "b.jsonl");
    writeFileSync(
      first,
      [
        JSON.stringify({ schemaVersion: 1, kind: "dropped", dropped: 1 }),
        JSON.stringify(edited({ qh: "qh-a-mcp", timestamp: at, path: "mcp" })),
        JSON.stringify(edited({ qh: "qh-a-rest", timestamp: at })),
      ].join("\n") + "\n",
    );
    writeFileSync(
      second,
      [
        JSON.stringify(edited({ qh: "qh-b-match", timestamp: at })),
        "",
        JSON.stringify(edited({ qh: "qh-b-reorder", timestamp: at, path: "mcp", returned: ["fused-b", "fused-a"] })),
        JSON.stringify(edited({ qh: "qh-b-sub", timestamp: at, returned: ["fused-a", "fused-x"] })),
      ].join("\n") + "\n",
    );
    const expected = [
      `MISMATCH ${second}:3 qh=qh-b-reorder timestamp=${at} path=mcp expected=["fused-a","fused-b"] returned=["fused-b","fused-a"]`,
      `MISMATCH ${second}:4 qh=qh-b-sub timestamp=${at} path=rest expected=["fused-a","fused-b"] returned=["fused-a","fused-x"]`,
      'SUMMARY {"files":2,"lines":6,"unparseable":0,"markers":1,"compared":5,"mismatches":2,"skipped":{"skill":0,"abstained":0,"guarded":0,"unusable-flags":0,"unusable-limit":0,"unusable-fused":0,"unusable-returned":0,"unknown-path":0},"comparedByPath":{"mcp":2,"rest":3}}',
      "",
    ].join("\n");

    for (const args of [[dir], [first, second]]) {
      const result = run(args);
      expect({ args, status: result.status }).toEqual({ args, status: 1 });
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(expected);
    }
  }, 60_000);

  test("reports both files when opposite sides of the comparison are empty", () => {
    const dir = join(root, "pair");
    mkdirSync(dir);
    const a = write("pair/a.jsonl", [edited({ filters: { limit: 0 }, returned: ["fused-a"] })]);
    const b = write("pair/b.jsonl", [edited({ path: "mcp", returned: [] })]);
    for (const args of [[dir], [a, b]]) {
      const r = run(args);
      expect(r.status).toBe(1);
      expect(r.stderr).toBe("");
      expect(r.stdout.split("\n").filter(s => s.startsWith("MISMATCH "))).toEqual([
        `MISMATCH ${a}:1 qh=${line.qh} timestamp=${line.timestamp} path=rest expected=[] returned=["fused-a"]`,
        `MISMATCH ${b}:1 qh=${line.qh} timestamp=${line.timestamp} path=mcp expected=["fused-a","fused-b"] returned=[]`,
      ]);
      expect(summaryOf(r)).toMatchObject({ files: 2, lines: 2, compared: 2, mismatches: 2 });
    }
  }, 60_000);
});
