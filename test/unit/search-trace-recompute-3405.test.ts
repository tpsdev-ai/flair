/**
 * flair#3405 slice 2b — the search-trace returned-id recompute script.
 *
 * Every fixture line in the matching cases is produced by the real writer
 * (`resources/search-trace.ts`); the differing cases are hand-edited copies of
 * that line. The real-Harper seam lives in
 * test/integration/search-trace-3405.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const path = join(root, name);
  writeFileSync(
    path,
    lines.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") + "\n",
  );
  return path;
}

function edited(overrides: Record<string, unknown>): any {
  return { ...line, ...overrides };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flair-recompute-"));
  process.env.ROOTPATH = root;
  process.env.FLAIR_SEARCH_TRACE = "1";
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
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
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

  test("each line the derivation cannot read is skipped by its own reason", () => {
    mkdirSync(join(root, "unusable"));
    const dir = join(root, "unusable");
    writeFileSync(
      join(dir, "no-limit.jsonl"),
      JSON.stringify(edited({ filters: { tag: null } })) + "\n",
    );
    writeFileSync(
      join(dir, "no-fused.jsonl"),
      JSON.stringify(edited({ legs: { vector: [], bm25: [], fused: [{ id: 3 }] } })) + "\n",
    );
    writeFileSync(
      join(dir, "no-returned.jsonl"),
      JSON.stringify(edited({ returned: [1, 2] })) + "\n",
    );
    const result = run([dir]);
    expect(result.status).toBe(0);
    const counts = summaryOf(result);
    expect(counts.skipped["unusable-limit"]).toBe(1);
    expect(counts.skipped["unusable-fused"]).toBe(1);
    expect(counts.skipped["unusable-returned"]).toBe(1);
    expect(counts.compared).toBe(0);
    expect(counts.mismatches).toBe(0);
    expect(result.stdout).not.toContain("MISMATCH");
  });

  test("empty input exits 2 with a message", () => {
    const emptyFile = write("empty.jsonl", []);
    const fromFile = run([emptyFile]);
    expect(fromFile.status).toBe(2);
    expect(fromFile.stderr).toContain("empty input");

    mkdirSync(join(root, "empty-dir"));
    const fromDir = run([join(root, "empty-dir")]);
    expect(fromDir.status).toBe(2);
    expect(fromDir.stderr).toContain("no line files");
  });

  test("a query file in the directory is never read or printed", () => {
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
