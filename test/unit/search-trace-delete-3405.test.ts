/**
 * flair#3405 slice G3 — the search-trace deletion script.
 *
 * CLI cases spawn `nodeBin()` so the documented `node` command is the one
 * under test. In-process cases call `deleteSearchTrace` for the grace and
 * post-delete races, and inject short journal writes and sync failures through
 * `journalIo`. Three fixtures seed their trace through `resources/search-trace.ts`,
 * including both new cap-marker cases.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _sampleDirectoryForTests,
  _totalThresholdForTests,
  DELETION_JOURNAL,
  deleteSearchTrace,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_SWITCH,
  SearchTraceDeleteError,
} from "../../scripts/search-trace-delete.mjs";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  _searchTracePathsForTests,
  _searchTraceSettingsForTests,
  _setSearchTraceWriteForTests,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";
import { nodeBin } from "../helpers/node-runtime";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "search-trace-delete.mjs");
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const roots: string[] = [];

function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), "flair-trace-delete-"));
  roots.push(root);
  return root;
}

function tracePath(root: string, name: string, text = "{}\n"): string {
  const dir = join(root, SEARCH_TRACE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function switchFile(root: string): string {
  const path = join(root, SEARCH_TRACE_SWITCH);
  writeFileSync(path, "", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function run(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(nodeBin(), [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000, env });
}

function journalRows(root: string): any[] {
  return readFileSync(join(root, DELETION_JOURNAL), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function writeJournal(root: string, rows: string[], trailingNewline = true): string {
  const path = join(root, DELETION_JOURNAL);
  const text = rows.join("\n") + (trailingNewline && rows.length > 0 ? "\n" : "");
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

async function refusal(promise: Promise<unknown>): Promise<SearchTraceDeleteError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(SearchTraceDeleteError);
    return err as SearchTraceDeleteError;
  }
  throw new Error("expected a refusal");
}

/** Seed a trace with the real writer under the given settings, then restore env. */
async function seedWriterTrace(
  root: string,
  env: Record<string, string>,
  act: () => void,
): Promise<void> {
  const names = [
    "ROOTPATH",
    "FLAIR_SEARCH_TRACE",
    "FLAIR_SEARCH_TRACE_MAX_BYTES",
    "FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const name of names) saved[name] = process.env[name];
  process.env.ROOTPATH = root;
  process.env.FLAIR_SEARCH_TRACE = "1";
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  writeFileSync(join(root, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
  _resetSearchTraceForTests();
  try {
    act();
    await _searchTraceFlushForTests();
  } finally {
    _resetSearchTraceForTests();
    _setSearchTraceWriteForTests(null);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("flair#3405 G3 — the documented command", () => {
  test("removes the trace and the switch and journals both statuses", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);

    const result = run([root]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("removed");
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(false);
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(rows[1].reconciled).toBeUndefined();
    expect(statSync(join(root, "search-trace-deletions.jsonl")).mode & 0o777).toBe(0o600);
  }, 60_000);

  test("an absent trace directory with no pending entry exits 0 and writes no journal", () => {
    const root = dataDir();
    const result = run([root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no trace directory");
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("zero and two arguments exit 2 with the usage line", () => {
    const root = dataDir();
    const none = run([]);
    const two = run([root, root]);
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("usage:");
    expect(two.status).toBe(2);
    expect(two.stderr).toContain("usage:");
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("the switch alone is removed and no journal is written", () => {
    const root = dataDir();
    switchFile(root);
    const kept = join(root, "kept.txt");
    writeFileSync(kept, "kept\n");

    const result = run([root]);

    expect(result.status).toBe(0);
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(false);
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
    expect(readFileSync(kept, "utf8")).toBe("kept\n");
  }, 60_000);
});

test("the declaration requires both constructor strings", () => {
  const err = new SearchTraceDeleteError("E_CODE", "a message");
  expect(err.code).toBe("E_CODE");
  expect(err.message).toBe("a message");
  // @ts-expect-error the constructor requires a code and a message
  const missing = () => new SearchTraceDeleteError();
  expect(typeof missing).toBe("function");
});

describe("flair#3405 G3 — first-pass validation refusals leave the trace intact", () => {
  test("a link child is refused by name and no trace child is deleted in that pass", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "keep me", { mode: 0o600 });
    symlinkSync(outside, join(root, SEARCH_TRACE_DIR, "1700000000000-1.jsonl"));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("1700000000000-1.jsonl");
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(readFileSync(outside, "utf8")).toBe("keep me");
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(false);
  }, 60_000);

  test("an unknown entry is refused by name and no trace child is deleted in that pass", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    tracePath(root, "notes.txt", "do not delete");
    switchFile(root);

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("notes.txt");
    expect(result.stderr).toContain("unknown entry");
    expect(result.stderr).toContain(join(root, SEARCH_TRACE_DIR, "notes.txt"));
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(readFileSync(join(root, SEARCH_TRACE_DIR, "notes.txt"), "utf8")).toBe("do not delete");
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(false);
  }, 60_000);

  test("a link at search-trace is refused and its target is untouched", () => {
    const root = dataDir();
    const target = join(root, "target");
    mkdirSync(target);
    const kept = join(target, "1700000000000-0.jsonl");
    writeFileSync(kept, "{}\n");
    switchFile(root);
    symlinkSync(target, join(root, SEARCH_TRACE_DIR));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(kept, "utf8")).toBe("{}\n");
  }, 60_000);

  test("a switch that is a directory is refused and the trace is untouched", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    mkdirSync(join(root, SEARCH_TRACE_SWITCH));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(SEARCH_TRACE_SWITCH);
    expect(result.stderr).toContain("not a regular file");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 60_000);

  test("an output file with a second link is refused", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    linkSync(kept, join(root, "outside-line"));
    switchFile(root);

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("1700000000000-0.jsonl");
    expect(result.stderr).toContain("2 links");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 60_000);

  test("a hard-linked key is accepted and removed", () => {
    const root = dataDir();
    const key = tracePath(root, "hmac-key", "k".repeat(32));
    linkSync(key, join(root, "key-alias"));
    switchFile(root);

    const result = run([root]);
    expect(result.status).toBe(0);
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
    expect(existsSync(join(root, "key-alias"))).toBe(true);
  }, 60_000);

  test("group-only and other-only bits are refused against an owner-only baseline", async () => {
    for (const mode of [0o640, 0o604]) {
      const root = dataDir();
      const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
      chmodSync(kept, mode);
      switchFile(root);

      const err = await refusal(deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 }));
      expect(err.code).toBe("TRACE_ENTRY_PERMISSIONS");
      expect(err.message).toContain(kept);
      expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');

      chmodSync(kept, 0o600);
      const baseline = await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
      expect(baseline.removed).toBe(true);
    }
  }, 60_000);

  test("a directory child with an expected basename is refused", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const child = join(root, SEARCH_TRACE_DIR, "1700000000000-1.jsonl");
    mkdirSync(child, { mode: 0o700 });
    switchFile(root);

    const err = await refusal(deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 }));
    expect(err.code).toBe("TRACE_ENTRY_NOT_FILE");
    expect(err.message).toContain(child);
    expect(existsSync(child)).toBe(true);
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("a child owned by another uid is refused through an injected uid", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const uid = (process.getuid?.() ?? 0) + 1;

    const err = await refusal(deleteSearchTrace({ dataDir: root, graceIntervalMs: 5, uid }));
    expect(err.code).toBe("TRACE_ENTRY_OWNER");
    expect(err.message).toContain(kept);
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("the switch is already absent in the first sampling callback", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const sw = switchFile(root);
    const observed: { sawSwitch: boolean | null } = { sawSwitch: null };

    await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 5,
      hooks: {
        onSample: ({ count }) => {
          if (count === 1) observed.sawSwitch = existsSync(sw);
        },
      },
    });

    expect(observed.sawSwitch).toBe(false);
  }, 60_000);

  test("a link at the switch is refused and its target is untouched", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const outside = join(root, "outside-switch");
    writeFileSync(outside, "");
    symlinkSync(outside, join(root, SEARCH_TRACE_SWITCH));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(SEARCH_TRACE_SWITCH);
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(outside, "utf8")).toBe("");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 60_000);
});

describe("flair#3405 G3 — journal validation and reconciliation", () => {
  function pendingRow(
    startedAt = "2026-01-01T00:00:00.000Z",
    runId = "0123456789abcdef",
  ): string {
    return `${JSON.stringify({
      schemaVersion: 1,
      status: "pending",
      runId,
      startedAt,
      switchRemoved: true,
      reason: "unknown",
      capMarker: false,
      capMarkerRecords: 0,
      totalThresholdBytes: 2 * 1024 * 1024 * 1024,
      counts: { files: 1, bytes: 10, lines: 1, queryEntries: 0 },
      schemaVersions: [1],
      buildCommits: [],
    })}\n`;
  }

  function completedRow(
    startedAt = "2026-01-01T00:00:00.000Z",
    runId = "0123456789abcdef",
  ): string {
    return `${JSON.stringify({
      schemaVersion: 1,
      status: "completed",
      runId,
      startedAt,
      completedAt: "2026-01-01T00:00:01.000Z",
      switchRemoved: true,
      reason: "unknown",
      capMarker: false,
      capMarkerRecords: 0,
      totalThresholdBytes: 2 * 1024 * 1024 * 1024,
      counts: { files: 1, bytes: 10, lines: 1, queryEntries: 0 },
      schemaVersions: [1],
      buildCommits: [],
    })}\n`;
  }

  test("a normal deletion with no switch records switchRemoved false", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    expect(journalRows(root).map((row) => row.switchRemoved)).toEqual([false, false]);
  }, 60_000);

  test("a normal deletion keeps earlier journal rows", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const earlier = completedRow("2025-12-01T00:00:00.000Z", "ffffffffffffffff").trimEnd();
    writeJournal(root, [earlier]);

    const result = run([root]);
    expect(result.status).toBe(0);
    const rows = journalRows(root);
    expect(rows[0]).toEqual(JSON.parse(earlier));
    expect(rows.map((row) => row.status)).toEqual(["completed", "pending", "completed"]);
  }, 60_000);

  test("a journal with group or other permission bits is refused and nothing is removed", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    writeJournal(root, [pendingRow().trimEnd()]);
    chmodSync(join(root, DELETION_JOURNAL), 0o644);

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(DELETION_JOURNAL);
    expect(result.stderr).toContain("group or other");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(statSync(join(root, DELETION_JOURNAL)).mode & 0o777).toBe(0o644);
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(true);
  }, 60_000);

  test("a journal that is a directory is refused", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    mkdirSync(join(root, DELETION_JOURNAL));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(DELETION_JOURNAL);
    expect(result.stderr).toContain("not a regular file");
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(true);
  }, 60_000);

  test("a hard-linked journal is refused", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const journal = writeJournal(root, [pendingRow().trimEnd()]);
    linkSync(journal, join(root, "journal-alias"));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(DELETION_JOURNAL);
    expect(result.stderr).toContain("2 links");
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(true);
  }, 60_000);

  test("a journal that is a symbolic link is refused and its target is untouched", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const target = join(root, "journal-target");
    writeFileSync(target, pendingRow(), { mode: 0o600 });
    chmodSync(target, 0o600);
    symlinkSync(target, join(root, DELETION_JOURNAL));

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(DELETION_JOURNAL);
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(target, "utf8")).toBe(pendingRow());
  }, 60_000);

  test("an interrupted append with no final newline is refused", () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    writeJournal(root, [pendingRow().trimEnd()], false);

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(DELETION_JOURNAL);
    expect(result.stderr).toContain("incomplete");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(true);
  }, 60_000);

  test("a lost completion is reconciled when the trace is gone", () => {
    const root = dataDir();
    writeJournal(root, [pendingRow().trimEnd()]);

    const result = run([root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("recorded the missing completion");
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(rows[1].reconciled).toBe(true);
    expect(rows[1].startedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(rows[1].counts.files).toBe(1);
  }, 60_000);

  test("the last pending entry is reconciled after an earlier completion with the same startedAt", () => {
    const root = dataDir();
    const startedAt = "2026-01-01T00:00:00.000Z";
    writeJournal(root, [
      pendingRow(startedAt, "aaaaaaaaaaaaaaaa").trimEnd(),
      completedRow(startedAt, "aaaaaaaaaaaaaaaa").trimEnd(),
      pendingRow(startedAt, "bbbbbbbbbbbbbbbb").trimEnd(),
    ]);

    const result = run([root]);
    expect(result.status).toBe(0);
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual([
      "pending",
      "completed",
      "pending",
      "completed",
    ]);
    expect(rows[3].reconciled).toBe(true);
    expect(rows[3].runId).toBe("bbbbbbbbbbbbbbbb");
    expect(rows[3].startedAt).toBe(startedAt);
  }, 60_000);

  test("a reconciliation continues the normal path and removes an existing switch", () => {
    const root = dataDir();
    const sw = switchFile(root);
    writeJournal(root, [pendingRow().trimEnd()]);

    const result = run([root]);
    expect(result.status).toBe(0);
    expect(existsSync(sw)).toBe(false);
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(rows[1].reconciled).toBe(true);
    expect(rows[1].inventory).toBe("pending");
  }, 60_000);

  test("a further run after a reconciliation appends nothing", () => {
    const root = dataDir();
    writeJournal(root, [
      completedRow().trimEnd(),
      pendingRow().trimEnd(),
    ]);
    expect(run([root]).status).toBe(0);
    const before = journalRows(root);
    expect(before.map((row) => row.status)).toEqual(["completed", "pending", "completed"]);
    expect(run([root]).status).toBe(0);
    expect(journalRows(root)).toEqual(before);
  }, 60_000);

  test("a last pending entry with an extra counts key is refused by name", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const row = JSON.parse(pendingRow());
    row.counts.qh = "deadbeef";
    writeJournal(root, [JSON.stringify(row)]);

    const err = await refusal(deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 }));
    expect(err.code).toBe("JOURNAL_ENTRY_INVALID");
    expect(err.message).toContain("counts");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(true);
    expect(journalRows(root).length).toBe(1);
  }, 60_000);

  test("every validated field of the last pending entry is refused by name", async () => {
    const base = JSON.parse(pendingRow());
    const mutations: [string, (row: any) => void][] = [
      ["schemaVersion", (row) => { row.schemaVersion = 2; }],
      ["startedAt", (row) => { row.startedAt = "2026-01-01T00:00:00Z"; }],
      ["runId", (row) => { row.runId = "NOT-A-RUN-ID"; }],
      ["switchRemoved", (row) => { row.switchRemoved = "true"; }],
      ["reason", (row) => { row.reason = "time"; }],
      ["capMarker", (row) => { row.capMarker = 0; }],
      ["capMarkerRecords", (row) => { row.capMarkerRecords = -1; }],
      ["counts.files", (row) => { row.counts.files = -1; }],
      ["counts.bytes", (row) => { row.counts.bytes = 1.5; }],
      ["counts.lines", (row) => { row.counts.lines = "1"; }],
      ["counts.queryEntries", (row) => { row.counts.queryEntries = 0.5; }],
      ["totalThresholdBytes", (row) => { row.totalThresholdBytes = "2GiB"; }],
      ["schemaVersions", (row) => { row.schemaVersions = [1, "1"]; }],
      ["buildCommits", (row) => { row.buildCommits = ["not-a-commit"]; }],
      ["counts", (row) => { row.counts = null; }],
      ["schemaVersions", (row) => { row.schemaVersions = null; }],
      ["buildCommits", (row) => { row.buildCommits = null; }],
    ];
    for (const [field, mutate] of mutations) {
      const root = dataDir();
      const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
      switchFile(root);
      const row = JSON.parse(JSON.stringify(base));
      mutate(row);
      const journal = writeJournal(root, [JSON.stringify(row)]);
      const before = readFileSync(journal, "utf8");

      const err = await refusal(deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 }));

      expect(err.code).toBe("JOURNAL_ENTRY_INVALID");
      expect(err.message).toContain(field);
      expect(readFileSync(journal, "utf8")).toBe(before);
      expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
      expect(journalRows(root).length).toBe(1);
      expect(existsSync(join(root, SEARCH_TRACE_SWITCH))).toBe(true);
    }
  }, 60_000);

  test("reconciliation excludes an unrecognized top-level pending field", () => {
    const root = dataDir();
    const row = JSON.parse(pendingRow());
    row.unexpectedTopLevel = "must not be copied";
    writeJournal(root, [JSON.stringify(row)]);

    const result = run([root]);
    expect(result.status).toBe(0);
    const completed = journalRows(root)[1];
    expect(completed.status).toBe("completed");
    expect(completed.reconciled).toBe(true);
    expect(Object.hasOwn(completed, "unexpectedTopLevel")).toBe(false);
  }, 60_000);

  test("pending, completed and reconciled records hold exactly the permitted fields", async () => {
    const root = dataDir();
    const lineText = '{"schemaVersion":1}\n';
    tracePath(root, "1700000000000-0.jsonl", lineText);
    switchFile(root);
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });

    const [pending, completed] = journalRows(root);
    expect(pending).toEqual({
      schemaVersion: 1,
      status: "pending",
      runId: expect.stringMatching(/^[0-9a-f]{16}$/),
      startedAt: expect.any(String),
      switchRemoved: true,
      reason: "unknown",
      capMarker: false,
      capMarkerRecords: 0,
      totalThresholdBytes: 2 * 1024 * 1024 * 1024,
      counts: {
        files: 1,
        bytes: Buffer.byteLength(lineText),
        lines: 1,
        queryEntries: 0,
      },
      schemaVersions: [1],
      buildCommits: [],
    });
    expect(completed).toEqual({
      ...pending,
      status: "completed",
      completedAt: expect.any(String),
    });

    const second = dataDir();
    writeJournal(second, [JSON.stringify(pending)]);
    expect(run([second]).status).toBe(0);
    const reconciled = journalRows(second)[1];
    expect(reconciled).toEqual({
      schemaVersion: 1,
      status: "completed",
      reconciled: true,
      inventory: "pending",
      runId: pending.runId,
      startedAt: pending.startedAt,
      completedAt: expect.any(String),
      switchRemoved: pending.switchRemoved,
      reason: pending.reason,
      capMarker: pending.capMarker,
      capMarkerRecords: pending.capMarkerRecords,
      totalThresholdBytes: pending.totalThresholdBytes,
      counts: pending.counts,
      schemaVersions: pending.schemaVersions,
      buildCommits: pending.buildCommits,
    });
  }, 60_000);

  test("a pending entry with the trace still present runs a normal deletion", () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    writeJournal(root, [pendingRow().trimEnd()]);

    const result = run([root]);
    expect(result.status).toBe(0);
    const rows = journalRows(root);
    expect(rows.some((row) => row.reconciled === true)).toBe(false);
    expect(rows.at(-1).status).toBe("completed");
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
  }, 60_000);
});

describe("flair#3405 G3 — complete pending writes precede trace-child deletion", () => {
  test("a short pending write is repeated until the entry is complete", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 5,
      journalIo: {
        write: (fd: number, buffer: Uint8Array, offset: number, length: number) =>
          writeSync(fd, buffer, offset, 1),
      },
    });
    expect(result.removed).toBe(true);
    const text = readFileSync(join(root, DELETION_JOURNAL), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending", "completed"]);
  }, 60_000);

  test("a failed pending write stops before the first trace-child unlink", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let unlinks = 0;
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: { write: () => { throw new Error("disk full"); } },
        hooks: { beforeUnlink: () => { unlinks += 1; } },
      }),
    );
    expect(err.code).toBe("JOURNAL_WRITE_FAILED");
    expect(err.message).toContain(DELETION_JOURNAL);
    expect(unlinks).toBe(0);
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 60_000);

  test("a graceMaxMs that is not a positive safe integer is refused before the switch", async () => {
    const root = dataDir();
    const sw = switchFile(root);
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    for (const value of [0, 1.5]) {
      const err = await refusal(deleteSearchTrace({ dataDir: root, graceMaxMs: value }));
      expect(err.code).toBe("INVALID_GRACE_MAX_MS");
    }
    expect(existsSync(sw)).toBe(true);
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("a thenable journal write is refused before the first trace-child unlink", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const other = tracePath(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
    const sw = switchFile(root);
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: {
          write: (() => Promise.resolve(0)) as unknown as () => number,
        },
      }),
    );
    expect(err.code).toBe("JOURNAL_IO_IS_ASYNC");
    expect(existsSync(sw)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(other)).toBe(true);
  }, 60_000);

  test("a thenable journal sync is refused before the first trace-child unlink", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const other = tracePath(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
    const sw = switchFile(root);
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: {
          sync: (() => Promise.resolve()) as unknown as () => void,
        },
      }),
    );
    expect(err.code).toBe("JOURNAL_IO_IS_ASYNC");
    expect(existsSync(sw)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(other)).toBe(true);
  }, 60_000);

  test("a thenable journal directory sync is refused before the first trace-child unlink", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const sw = switchFile(root);
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: {
          syncDirectory: (() => new Promise(() => {})) as unknown as (path: string) => void,
        },
      }),
    );
    expect(err.code).toBe("JOURNAL_IO_IS_ASYNC");
    expect(existsSync(sw)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a failed journal directory sync stops before the first trace-child unlink, on every pending append", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const failing = () => {
      throw new Error("directory sync refused");
    };

    const first = await refusal(
      deleteSearchTrace({ dataDir: root, graceIntervalMs: 5, journalIo: { syncDirectory: failing } }),
    );
    expect(first.code).toBe("JOURNAL_DIRECTORY_SYNC_FAILED");
    expect(first.message).toContain(DELETION_JOURNAL);
    expect(existsSync(kept)).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);

    const second = await refusal(
      deleteSearchTrace({ dataDir: root, graceIntervalMs: 5, journalIo: { syncDirectory: failing } }),
    );
    expect(second.code).toBe("JOURNAL_DIRECTORY_SYNC_FAILED");
    expect(existsSync(kept)).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending", "pending"]);

    const result = await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    expect(result.removed).toBe(true);
    expect(existsSync(kept)).toBe(false);
    expect(journalRows(root).map((row) => row.status)).toEqual([
      "pending",
      "pending",
      "pending",
      "completed",
    ]);
  }, 60_000);

  test("a failed pending sync stops before the first trace-child unlink", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: { sync: () => { throw new Error("sync refused"); } },
      }),
    );
    expect(err.code).toBe("JOURNAL_SYNC_FAILED");
    expect(err.message).toContain(DELETION_JOURNAL);
    expect(existsSync(kept)).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a failed completed write before any completion bytes are written fails with JOURNAL_WRITE_FAILED and the next run reconciles it", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let calls = 0;
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: {
          write: (fd, buffer, offset, length) => {
            calls += 1;
            if (calls > 1) throw new Error("write refused");
            return writeSync(fd, buffer, offset, length);
          },
        },
      }),
    );
    expect(err.code).toBe("JOURNAL_WRITE_FAILED");
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);

    const result = run([root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("recorded the missing completion");
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(rows[1].reconciled).toBe(true);
  }, 60_000);

  test("a failed completed sync is reported by name and leaves a readable journal", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let calls = 0;
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        journalIo: {
          sync: () => {
            calls += 1;
            if (calls > 1) throw new Error("sync refused");
          },
        },
      }),
    );
    expect(err.code).toBe("JOURNAL_SYNC_FAILED");
    expect(err.message).toContain(DELETION_JOURNAL);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
  }, 60_000);
});

describe("flair#3405 G3 — grace and retry passes", () => {
  test("a child that changes between grace samples delays deletion", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let created = 0;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 20,
      graceMaxMs: 5_000,
      hooks: {
        onSample: ({ count }) => {
          if (count !== 1) return;
          created = Date.now();
          tracePath(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
        },
      },
    });

    expect(result.removed).toBe(true);
    expect(result.samples).toBeGreaterThanOrEqual(3);
    expect(Date.now() - created).toBeGreaterThanOrEqual(20);
  }, 60_000);

  test("a sample pairs the name with both the mtime and the ctime", () => {
    const root = dataDir();
    const path = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const stats = lstatSync(path, { bigint: true });
    expect(_sampleDirectoryForTests(join(root, SEARCH_TRACE_DIR))).toBe(
      `1700000000000-0.jsonl\u0000${stats.mtimeNs}\u0000${stats.ctimeNs}`,
    );
  }, 60_000);

  test("a ctime-only change made by chmod restarts the sample pairing", async () => {
    const root = dataDir();
    const path = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let changed = 0;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 20,
      graceMaxMs: 5_000,
      hooks: {
        onSample: ({ count }) => {
          if (count !== 1) return;
          changed = Date.now();
          chmodSync(path, 0o400);
        },
      },
    });

    expect(result.removed).toBe(true);
    expect(result.samples).toBeGreaterThanOrEqual(3);
    expect(Date.now() - changed).toBeGreaterThanOrEqual(20);
  }, 60_000);

  // The 20 s limit is far above the 5 ms bound, so a slow machine does not fail this,
  // and far below the 40 s interval, so a wait that ignores the bound does.
  test("a grace with a 5 ms bound does not wait for a 40 s interval", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const started = Date.now();
    try {
      await deleteSearchTrace({ dataDir: root, graceIntervalMs: 40_000, graceMaxMs: 5 });
    } catch (err) {
      expect(err).toBeInstanceOf(SearchTraceDeleteError);
    }
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  test("a deadline that expires between sampling and acceptance refuses", async () => {
    const root = dataDir();
    const kept = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let calls = 0;

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 5,
        graceMaxMs: 1_000,
        clock: () => {
          calls += 1;
          return calls <= 3 ? 0n : 5_000_000_000n;
        },
      }),
    );

    expect(err.code).toBe("TRACE_DID_NOT_SETTLE");
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);

  test("a busy directory fails with the named error and retains its children", async () => {
    const root = dataDir();
    const busy = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const started = Date.now();
    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        graceMaxMs: 200,
        hooks: {
          onSample: () => {
            const now = new Date();
            utimesSync(busy, now, now);
            appendFileSync(busy, "");
          },
        },
      }),
    );
    expect(err.message).toContain("did not settle");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 60_000);
});

describe("flair#3405 G3 — later passes", () => {
  test("a file created after the first pass is removed and counted by the completed entry", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", `{"schemaVersion":1,"buildCommit":"${COMMIT_A}"}\n`);
    switchFile(root);

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 10,
      hooks: {
        afterPass: ({ pass }) => {
          if (pass === 0) {
            tracePath(root, "1700000000000-9.jsonl", `{"schemaVersion":1,"buildCommit":"${COMMIT_B}"}\n`);
          }
        },
      },
    });

    expect(result.passes).toBe(1);
    const rows = journalRows(root);
    expect(rows[0].counts.files).toBe(1);
    expect(rows[1].counts.files).toBe(2);
    expect(rows[1].buildCommits).toEqual([COMMIT_A, COMMIT_B]);
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
  }, 60_000);

  test("a file created after the first pass waits for a settle check before the retry pass", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let created = 0;
    let unlinked = 0;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 50,
      graceMaxMs: 5_000,
      hooks: {
        afterPass: ({ pass }) => {
          if (pass !== 0) return;
          created = Date.now();
          tracePath(root, "1700000000000-9.jsonl", "{}\n");
        },
        beforeUnlink: (entry) => {
          if (entry.name === "1700000000000-9.jsonl") unlinked = Date.now();
        },
      },
    });

    expect(result.removed).toBe(true);
    expect(result.passes).toBe(1);
    expect(unlinked - created).toBeGreaterThanOrEqual(50);
  }, 60_000);

  test("a file arriving before rmdir forces another pass", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    tracePath(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let added = false;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 10,
      hooks: {
        beforeUnlink: () => {
          if (added) return;
          added = true;
          tracePath(root, "1700000000000-7.jsonl", '{"schemaVersion":1}\n');
        },
      },
    });

    expect(result.passes).toBe(1);
    expect(result.removed).toBe(true);
    expect(journalRows(root)[1].counts.files).toBe(3);
  }, 60_000);

  test("an invalid child that appears on a retry is refused after the earlier pass deleted", async () => {
    const root = dataDir();
    const first = tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        hooks: {
          afterPass: ({ pass }) => {
            if (pass === 0) tracePath(root, "notes.txt", "late");
          },
        },
      }),
    );

    expect(err.code).toBe("TRACE_ENTRY_UNKNOWN");
    expect(err.message).toContain("notes.txt");
    expect(existsSync(first)).toBe(false);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a trace directory replaced by a link on a retry is refused without sampling through it", async () => {
    const targets = ["directory", "dangling", "file"] as const;
    for (const target of targets) {
      const root = dataDir();
      tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
      switchFile(root);
      const outside = join(root, "outside-target");
      let kept: string | null = null;
      if (target === "directory") {
        mkdirSync(outside);
        kept = join(outside, "kept.jsonl");
        writeFileSync(kept, "keep\n");
      } else if (target === "file") {
        kept = outside;
        writeFileSync(kept, "keep\n");
      }
      const dir = join(root, SEARCH_TRACE_DIR);
      let replaced = false;
      let retrySamples = 0;

      const err = await refusal(
        deleteSearchTrace({
          dataDir: root,
          graceIntervalMs: 10,
          hooks: {
            onSample: () => {
              if (replaced) retrySamples += 1;
            },
            afterPass: ({ pass }) => {
              if (pass !== 0) return;
              tracePath(root, "1700000000000-9.jsonl", "{}\n");
              rmSync(join(dir, "1700000000000-9.jsonl"));
              rmSync(dir, { recursive: true });
              symlinkSync(target === "dangling" ? join(root, "missing-target") : outside, dir);
              replaced = true;
            },
          },
        }),
      );

      expect(err.code).toBe("TRACE_DIRECTORY_IS_LINK");
      expect(lstatSync(dir).isSymbolicLink()).toBe(true);
      expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
      expect(retrySamples).toBe(0);
      if (kept !== null) expect(readFileSync(kept, "utf8")).toBe("keep\n");
    }
  }, 60_000);

  test("a retry directory recreated as a directory after an absent sample is refused before completion", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const dir = join(root, SEARCH_TRACE_DIR);
    const child = join(dir, "1700000000000-7.jsonl");
    let inRetry = false;
    let recreated = false;

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        hooks: {
          afterPass: ({ pass }) => {
            if (pass === 0) {
              inRetry = true;
              tracePath(root, "1700000000000-8.jsonl", "{}\n");
            }
          },
          onSample: ({ count }) => {
            if (!inRetry) return;
            if (count === 1) {
              rmSync(dir, { recursive: true });
              return;
            }
            if (count === 2 && !recreated) {
              recreated = true;
              mkdirSync(dir, { mode: 0o700 });
              chmodSync(dir, 0o700);
              writeFileSync(child, "keep\n", { mode: 0o600 });
              chmodSync(child, 0o600);
            }
          },
        },
      }),
    );

    expect(err.code).toBe("TRACE_DIRECTORY_NOT_REMOVED");
    expect(readFileSync(child, "utf8")).toBe("keep\n");
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a retry directory recreated as a dangling link after an absent sample is refused before completion", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const dir = join(root, SEARCH_TRACE_DIR);
    const target = join(root, "missing-target");
    let inRetry = false;
    let recreated = false;

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        hooks: {
          afterPass: ({ pass }) => {
            if (pass === 0) {
              inRetry = true;
              tracePath(root, "1700000000000-8.jsonl", "{}\n");
            }
          },
          onSample: ({ count }) => {
            if (!inRetry) return;
            if (count === 1) {
              rmSync(dir, { recursive: true });
              return;
            }
            if (count === 2 && !recreated) {
              recreated = true;
              symlinkSync(target, dir);
            }
          },
        },
      }),
    );

    expect(err.code).toBe("TRACE_DIRECTORY_IS_LINK");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a retry directory replaced by a link during settling is refused before the retry pass", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const dir = join(root, SEARCH_TRACE_DIR);
    const outside = join(root, "outside-target");
    mkdirSync(outside, { mode: 0o700 });
    chmodSync(outside, 0o700);
    const kept = join(outside, "kept.jsonl");
    writeFileSync(kept, "keep\n", { mode: 0o600 });
    chmodSync(kept, 0o600);
    let inRetry = false;
    let replaced = false;

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        hooks: {
          afterPass: ({ pass }) => {
            if (pass === 0) {
              inRetry = true;
              tracePath(root, "1700000000000-8.jsonl", "{}\n");
            }
          },
          onSample: ({ count }) => {
            if (!inRetry || count !== 1 || replaced) return;
            replaced = true;
            rmSync(dir, { recursive: true });
            symlinkSync(outside, dir);
          },
        },
      }),
    );

    expect(err.code).toBe("TRACE_DIRECTORY_IS_LINK");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readFileSync(kept, "utf8")).toBe("keep\n");
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("the default limit is four passes", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let passes = 0;

    const err = await refusal(
      deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        hooks: {
          afterPass: ({ pass }) => {
            passes += 1;
            tracePath(root, `17000000000${pass}-0.jsonl`, "{}\n");
          },
        },
      }),
    );

    expect(passes).toBe(4);
    expect(err.message).toContain("after 4 deletion passes");
    expect(journalRows(root).map((row) => row.status)).toEqual(["pending"]);
  }, 60_000);

  test("a regular file at the trace directory path is named as a file, not as a non-file", () => {
    const root = dataDir();
    writeFileSync(join(root, SEARCH_TRACE_DIR), "not a directory\n");
    switchFile(root);

    const result = run([root]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("is a regular file, not a directory");
    expect(result.stderr).not.toContain("not a regular file, not a directory");
  }, 60_000);
});

describe("flair#3405 G3 — journal content", () => {
  test("the real writer's trace leaves no query text, qh, id or key bytes in the journal", async () => {
    const root = dataDir();
    const saved = {
      ROOTPATH: process.env.ROOTPATH,
      FLAIR_SEARCH_TRACE: process.env.FLAIR_SEARCH_TRACE,
      FLAIR_SEARCH_TRACE_MAX_BYTES: process.env.FLAIR_SEARCH_TRACE_MAX_BYTES,
      FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES: process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES,
    };
    process.env.ROOTPATH = root;
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "8192";
    process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = "1048576";
    writeFileSync(join(root, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
    _resetSearchTraceForTests();
    try {
      const trace = startSearchTrace({
        path: "rest",
        agentId: "agent-a",
        q: "SECRETQUERYTEXT-G3-3405",
        mode: "hybrid",
        filters: { limit: 1, tag: null },
      });
      expect(trace).not.toBeNull();
      trace!.captureLegs({
        vector: [{ id: "SECRETID-ALPHA-G3", updatedAt: "2026-01-01T00:00:00.000Z" }],
        bm25: [],
        fused: [{ id: "SECRETID-ALPHA-G3", updatedAt: "2026-01-01T00:00:00.000Z" }],
      });
      trace!.record({ returned: ["SECRETID-ALPHA-G3"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();

      const paths = _searchTracePathsForTests();
      const line = JSON.parse(readFileSync(paths.linePath, "utf8").trim());
      const expectedCommits =
        typeof line.buildCommit === "string" ? [line.buildCommit] : [];
      const lineBytes = statSync(paths.linePath).size;
      const queryBytes = statSync(paths.queryPath).size;
      const keyBytes = statSync(join(root, SEARCH_TRACE_DIR, "hmac-key")).size;
      const key = readFileSync(join(root, SEARCH_TRACE_DIR, "hmac-key")).toString("latin1");
      const qh = JSON.parse(readFileSync(paths.queryPath, "utf8").trim()).qh as string;

      const result = run([root], { ...process.env });
      expect(result.status).toBe(0);

      const text = readFileSync(join(root, DELETION_JOURNAL), "utf8");
      expect(text).not.toContain("SECRETQUERYTEXT-G3-3405");
      expect(text).not.toContain("SECRETID-ALPHA-G3");
      expect(text).not.toContain("agent-a");
      expect(text.includes(key)).toBe(false);
      expect(text).not.toContain(qh);
      expect(text).not.toContain(Buffer.from(key, "latin1").toString("hex"));
      expect(text).not.toContain(JSON.stringify([...Buffer.from(key, "latin1")]));

      const rows = journalRows(root);
      expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
      for (const row of rows) {
        expect(row.schemaVersion).toBe(1);
        expect(row.switchRemoved).toBe(true);
        expect(row.reason).toBe("unknown");
        expect(row.capMarker).toBe(false);
        expect(row.totalThresholdBytes).toBe(1048576);
        expect(row.counts).toEqual({
          files: 3,
          bytes: lineBytes + queryBytes + keyBytes,
          lines: 1,
          queryEntries: 1,
        });
        expect(row.capMarkerRecords).toBe(0);
        expect(row.schemaVersions).toEqual([1]);
        expect(row.buildCommits).toEqual(expectedCommits);
      }
    } finally {
      _resetSearchTraceForTests();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 60_000);

  test("the deletion parser's 0001 case reads one byte", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const saved = process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
    process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = "0001";
    try {
      const result = await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
      expect(result.reason).toBe("total");
      expect(journalRows(root)[1].totalThresholdBytes).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
      else process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = saved;
    }
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
  }, 60_000);

  test("the real writer's two cap markers count as markers, not queries", async () => {
    const root = dataDir();
    await seedWriterTrace(
      root,
      { FLAIR_SEARCH_TRACE_MAX_BYTES: "1", FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES: "1048576" },
      () => {
        const trace = startSearchTrace({
          path: "rest",
          agentId: "agent-a",
          q: "cap-query",
          mode: "hybrid",
          filters: { limit: 1, tag: null },
        });
        trace!.record({ returned: [], abstained: true, guarded: false });
      },
    );
    switchFile(root);
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    const row = journalRows(root)[1];
    expect(row.counts.queryEntries).toBe(0);
    expect(row.capMarkerRecords).toBe(2);
    expect(row.capMarker).toBe(true);
    expect(row.reason).toBe("cap");
    expect(row.counts.lines).toBe(0);
  }, 60_000);

  test("a surviving query-file cap marker is counted when the line marker write fails", async () => {
    const root = dataDir();
    let markerWrites = 0;
    await seedWriterTrace(
      root,
      { FLAIR_SEARCH_TRACE_MAX_BYTES: "1", FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES: "1048576" },
      () => {
        _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
          if (Buffer.from(buffer).toString("utf8").includes("byte-cap-reached")) {
            markerWrites += 1;
            if (markerWrites === 1) throw new Error("line marker refused");
          }
          return writeSync(fd, buffer, offset, length);
        });
        const trace = startSearchTrace({
          path: "rest",
          agentId: "agent-a",
          q: "cap-query",
          mode: "hybrid",
          filters: { limit: 1, tag: null },
        });
        trace!.record({ returned: [], abstained: true, guarded: false });
      },
    );
    switchFile(root);
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    const row = journalRows(root)[1];
    expect(markerWrites).toBe(2);
    expect(row.counts.queryEntries).toBe(0);
    expect(row.capMarkerRecords).toBe(1);
    expect(row.reason).toBe("cap");
  }, 60_000);

  test("the deletion parser agrees with the writer's settings helper", () => {
    const saved = process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
    const fallback = 2 * 1024 * 1024 * 1024;
    const cases: [string, number][] = [
      ["0001", 1],
      ["007", 7],
      ["0", fallback],
      ["abc", fallback],
      ["1.5", fallback],
      ["1e3", fallback],
      ["+1", fallback],
      ["0x10", fallback],
      ["9007199254740993", fallback],
    ];
    try {
      for (const [value, expected] of cases) {
        process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = value;
        expect(_totalThresholdForTests()).toBe(expected);
        expect(_searchTraceSettingsForTests().maxTotalBytes).toBe(expected);
      }
    } finally {
      if (saved === undefined) delete process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
      else process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = saved;
    }
  }, 60_000);

  test("a byte total equal to the threshold is reported as total", async () => {
    const text = '{"schemaVersion":1}\n';
    const saved = process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
    try {
      for (const [offset, expected] of [[0, "total"], [1, "unknown"]] as const) {
        const root = dataDir();
        tracePath(root, "1700000000000-0.jsonl", text);
        switchFile(root);
        process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = String(Buffer.byteLength(text) + offset);
        await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
        expect(journalRows(root)[1].reason).toBe(expected);
      }
    } finally {
      if (saved === undefined) delete process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
      else process.env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES = saved;
    }
  }, 60_000);

  test("build metadata comes only from line records with a 40-hex commit", async () => {
    const root = dataDir();
    tracePath(
      root,
      "1700000000000-0.jsonl",
      `{"schemaVersion":1,"buildCommit":"${COMMIT_A}"}\n{"schemaVersion":2,"buildCommit":"${COMMIT_B}"}\n{"schemaVersion":1,"buildCommit":"not-a-commit"}\n`,
    );
    tracePath(
      root,
      "1700000000000-0.query.jsonl",
      `{"schemaVersion":1,"qh":"deadbeef","text":"secret","buildCommit":"${COMMIT_B}"}\n`,
    );
    switchFile(root);
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    const row = journalRows(root)[1];
    expect(row.buildCommits).toEqual([COMMIT_A]);
    expect(row.schemaVersions).toEqual([1]);
    expect(row.counts.lines).toBe(3);
    expect(row.counts.queryEntries).toBe(1);
    expect(readFileSync(join(root, DELETION_JOURNAL), "utf8")).not.toContain(COMMIT_B);
  }, 60_000);

  test("malformed records are skipped and still counted", async () => {
    const root = dataDir();
    tracePath(root, "1700000000000-0.jsonl", "not json\n[1,2]\nnull\n\n");
    switchFile(root);
    await deleteSearchTrace({ dataDir: root, graceIntervalMs: 5 });
    const row = journalRows(root)[1];
    expect(row.counts.lines).toBe(3);
    expect(row.capMarkerRecords).toBe(0);
    expect(row.schemaVersions).toEqual([]);
    expect(row.buildCommits).toEqual([]);
    expect(row.reason).toBe("unknown");
  }, 60_000);
});
