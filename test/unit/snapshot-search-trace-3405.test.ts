// snapshot-search-trace-3405.test.ts — a data snapshot leaves the search
// trace out (flair#3405 slice 2a). The trace directory and its operator
// switch file sit at the data-directory root; neither name, in any letter
// case, may appear at the root of the archive, so a restore carries no trace
// entries and no switch file. Similar names and the same names below the
// root are kept.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract as tarExtract } from "tar";
import { createDataSnapshot } from "../../src/cli";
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

    expect(existsSync(join(extractDir, SEARCH_TRACE_DIR))).toBe(false);
    expect(existsSync(join(extractDir, SEARCH_TRACE_MARKER))).toBe(false);
    expect(existsSync(join(extractDir, "harper-config.yaml"))).toBe(true);
    expect(existsSync(join(extractDir, "keys", "agent.key"))).toBe(true);
  });
  test("the two root names are left out in any letter case; similar names and nested names are kept", async () => {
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

    const rootNames = readdirSync(extractDir).map((name) => name.toLowerCase());
    expect(rootNames).not.toContain(SEARCH_TRACE_DIR);
    expect(rootNames).not.toContain(SEARCH_TRACE_MARKER);
    expect(readFileSync(join(extractDir, "search-trace-old", "notes.txt"), "utf8")).toBe("old notes\n");
    expect(readFileSync(join(extractDir, "search-trace.on.bak"), "utf8")).toBe("backup\n");
    expect(readFileSync(join(extractDir, "keys", "search-trace"), "utf8")).toBe("nested file\n");
    expect(readFileSync(join(extractDir, "keys", "search-trace.on"), "utf8")).toBe("nested switch\n");
  });
});
