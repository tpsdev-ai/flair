// snapshot-search-trace-3405.test.ts — a data snapshot skips the root entries
// `search-trace` and `search-trace.on` in any letter case (flair#3405 slice
// 2a); the trace directory and its operator switch file sit at the
// data-directory root. No root entry with either name, compared upper-cased
// and of any entry type, is archived. Upper-casing maps "\u017f" (long s) to
// "S"; the case-insensitive macOS volume tested also resolves "\u017f" as "s".
// Every snapshot case extracts the archive with real tar and compares the
// exact root list. The name filter leaves otherwise eligible matching entries
// beneath other roots unchanged.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract as tarExtract } from "tar";
import { createDataSnapshot } from "../../src/cli";
import { extractSnapshotSafely } from "../../src/lib/safe-snapshot-extract";
import { SEARCH_TRACE_DIR, SEARCH_TRACE_MARKER } from "../../src/lib/search-trace-names";
import {
  SEARCH_TRACE_DIR as RESOURCE_SEARCH_TRACE_DIR,
  SEARCH_TRACE_MARKER as RESOURCE_SEARCH_TRACE_MARKER,
} from "../../resources/search-trace";

describe("search trace names", () => {
  test("the CLI copies match the resource module", () => {
    expect(SEARCH_TRACE_DIR).toBe(RESOURCE_SEARCH_TRACE_DIR);
    expect(SEARCH_TRACE_MARKER).toBe(RESOURCE_SEARCH_TRACE_MARKER);
  });
});

describe("createDataSnapshot and the search trace", () => {
  let dataDir: string;
  let snapshotRoot: string;
  let extractDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "flair3405-data-"));
    snapshotRoot = mkdtempSync(join(tmpdir(), "flair3405-snaproot-"));
    extractDir = mkdtempSync(join(tmpdir(), "flair3405-extract-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
    rmSync(extractDir, { recursive: true, force: true });
  });

  test("the archive holds no trace file, no trace HMAC key and no switch file, and keeps ordinary files", async () => {
    const traceDir = join(dataDir, SEARCH_TRACE_DIR);
    mkdirSync(traceDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(traceDir, "1700000000000-1.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
    writeFileSync(join(traceDir, "1700000000000-1.query.jsonl"), '{"text":"q"}\n', { mode: 0o600 });
    writeFileSync(join(traceDir, "hmac-key"), Buffer.alloc(32, 7), { mode: 0o600 });
    writeFileSync(join(traceDir, "hmac-key.1234.1.tmp"), Buffer.alloc(32, 9), { mode: 0o600 });
    writeFileSync(join(dataDir, SEARCH_TRACE_MARKER), "", { mode: 0o600 });

    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(join(dataDir, "keys", "agent.key"), "key-material", { mode: 0o600 });
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["harper-config.yaml", "keys"]);
    expect(readFileSync(join(extractDir, "keys", "agent.key"), "utf8")).toBe("key-material");
  });
  test("the two root names are left out in any letter case; otherwise eligible similar and nested names are kept", async () => {
    const oddDir = join(dataDir, "Search-Trace");
    mkdirSync(oddDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(oddDir, "1700000000000-1.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
    writeFileSync(join(dataDir, "SEARCH-TRACE.ON"), "", { mode: 0o600 });

    mkdirSync(join(dataDir, "search-trace-old"), { recursive: true });
    writeFileSync(join(dataDir, "search-trace-old", "notes.txt"), "old notes\n");
    writeFileSync(join(dataDir, "search-trace.on.bak"), "backup\n");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(join(dataDir, "keys", "search-trace"), "nested file\n");
    writeFileSync(join(dataDir, "keys", "search-trace.on"), "nested switch\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["keys", "search-trace-old", "search-trace.on.bak"]);
    expect(readFileSync(join(extractDir, "search-trace-old", "notes.txt"), "utf8")).toBe("old notes\n");
    expect(readFileSync(join(extractDir, "search-trace.on.bak"), "utf8")).toBe("backup\n");
    expect(readFileSync(join(extractDir, "keys", "search-trace"), "utf8")).toBe("nested file\n");
    expect(readFileSync(join(extractDir, "keys", "search-trace.on"), "utf8")).toBe("nested switch\n");
  });

  test("the two root names are left out whatever the entry type; a nested directory of the same name is kept", async () => {
    writeFileSync(join(dataDir, "Search-Trace"), "a file, not the trace directory\n");
    mkdirSync(join(dataDir, "SEARCH-TRACE.ON"), { recursive: true });
    writeFileSync(join(dataDir, "SEARCH-TRACE.ON", "inside.txt"), "a directory, not the switch file\n");
    mkdirSync(join(dataDir, "keys", "search-trace"), { recursive: true });
    writeFileSync(join(dataDir, "keys", "search-trace", "notes.txt"), "nested notes\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["keys"]);
    expect(readFileSync(join(extractDir, "keys", "search-trace", "notes.txt"), "utf8")).toBe("nested notes\n");
  });

  test("the long-s spellings of both root names are left out", async () => {
    // Upper-casing maps "\u017f" (long s) to "S", so "\u017fearch-trace" is
    // reserved; the case-insensitive macOS volume tested also resolves it to
    // the same directory as "search-trace".
    const longS = "\u017f";
    mkdirSync(join(dataDir, `${longS}earch-trace`), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, `${longS}earch-trace`, "1700000000000-1.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
    writeFileSync(join(dataDir, `${longS}earch-trace.on`), "", { mode: 0o600 });
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["harper-config.yaml"]);
  });

  test("a symbolic link named as the switch file is left out and its target is kept", async () => {
    writeFileSync(join(dataDir, "notes.txt"), "ordinary notes\n");
    symlinkSync("notes.txt", join(dataDir, SEARCH_TRACE_MARKER));
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    symlinkSync("../notes.txt", join(dataDir, "keys", "search-trace.on"));

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["keys", "notes.txt"]);
    expect(readFileSync(join(extractDir, "notes.txt"), "utf8")).toBe("ordinary notes\n");
    expect(readlinkSync(join(extractDir, "keys", "search-trace.on"))).toBe("../notes.txt");
  });

  test("a symbolic link at the trace directory's path to an internal directory is left out and its target is kept", async () => {
    mkdirSync(join(dataDir, "stored"));
    writeFileSync(join(dataDir, "stored", "notes.txt"), "stored notes\n");
    symlinkSync("stored", join(dataDir, SEARCH_TRACE_DIR));
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["harper-config.yaml", "stored"]);
    expect(readFileSync(join(extractDir, "stored", "notes.txt"), "utf8")).toBe("stored notes\n");
  });

  test("a symbolic link at the trace directory's path to a directory outside the data directory is left out", async () => {
    const outside = mkdtempSync(join(tmpdir(), "flair3405-outside-"));
    try {
      writeFileSync(join(outside, "1700000000000-1.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
      symlinkSync(outside, join(dataDir, SEARCH_TRACE_DIR));
      writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

      const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
      await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

      expect(readdirSync(extractDir).sort()).toEqual(["harper-config.yaml"]);
      expect(readFileSync(join(extractDir, "harper-config.yaml"), "utf8")).toBe("some: config\n");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a symbolic link at the trace directory's path to a missing target is left out", async () => {
    symlinkSync("missing", join(dataDir, SEARCH_TRACE_DIR));
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await tarExtract({ file: snapshotPath, cwd: extractDir, preservePaths: true });

    expect(readdirSync(extractDir).sort()).toEqual(["harper-config.yaml"]);
    expect(readFileSync(join(extractDir, "harper-config.yaml"), "utf8")).toBe("some: config\n");
  });

  test("a deletion journal survives the snapshot with its bytes and mode while the trace stays out", async () => {
    mkdirSync(join(dataDir, SEARCH_TRACE_DIR), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, SEARCH_TRACE_DIR, "1700000000000-1.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
    writeFileSync(join(dataDir, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
    writeFileSync(join(dataDir, "notes.txt"), "ordinary notes\n", { mode: 0o600 });

    const { deleteSearchTrace, DELETION_JOURNAL } = await import("../../scripts/search-trace-delete.mjs");
    await deleteSearchTrace({ dataDir, graceIntervalMs: 5 });
    const journalBefore = readFileSync(join(dataDir, DELETION_JOURNAL));
    const modeBefore = statSync(join(dataDir, DELETION_JOURNAL)).mode & 0o777;

    mkdirSync(join(dataDir, SEARCH_TRACE_DIR), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, SEARCH_TRACE_DIR, "1700000000000-2.jsonl"), '{"schemaVersion":1}\n', { mode: 0o600 });
    writeFileSync(join(dataDir, SEARCH_TRACE_MARKER), "", { mode: 0o600 });

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    await extractSnapshotSafely({ file: snapshotPath, targetDir: extractDir });

    expect(readdirSync(extractDir).sort()).toEqual(["notes.txt", DELETION_JOURNAL]);
    expect(readFileSync(join(extractDir, DELETION_JOURNAL)).equals(journalBefore)).toBe(true);
    expect(statSync(join(extractDir, DELETION_JOURNAL)).mode & 0o777).toBe(modeBefore);
    expect(statSync(join(extractDir, DELETION_JOURNAL)).mode & 0o777).toBe(0o600);
  }, 60_000);
});
