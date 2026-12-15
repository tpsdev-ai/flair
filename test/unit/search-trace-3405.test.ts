/**
 * flair#3405 slice 1 — the search trace writer's own contract.
 *
 * These tests cover synchronous queueing, deferred appends, entry capacity and
 * worker-local write failures. Real-Harper path coverage lives in
 * test/integration/search-trace-3405.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { threadId } from "node:worker_threads";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  _searchTracePathsForTests,
  _searchTraceStatsForTests,
  _setSearchTraceWriteForTests,
  _setSearchTraceWorkerIdForTests,
  QUERY_TEXT_MAX_CHARS,
  SEARCH_TRACE_BUFFER_MAX,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_KEY_FILE,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";

let root: string;

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function listOrNull(path: string): string[] | null {
  try {
    return readdirSync(path);
  } catch {
    return null;
  }
}

/** Capture stderr writes made while `fn` runs. */
async function collectStderr(fn: () => void | Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any) => { lines.push(String(chunk)); return true; }) as any;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return lines;
}

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
}

function marker(): void {
  writeFileSync(join(root, SEARCH_TRACE_MARKER), "");
}

function traceSession(q = "unique query text") {
  return startSearchTrace({
    path: "rest",
    agentId: "agent-a",
    q,
    mode: "hybrid",
    filters: { limit: 5, tag: null },
  });
}

function parseLines(path: string): any[] {
  return (readOrNull(path) ?? "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Bytes of the complete non-marker lines in a trace file, newline included. */
function nonMarkerBytes(text: string): number {
  let total = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    if (JSON.parse(raw).kind === undefined) total += Buffer.byteLength(raw) + 1;
  }
  return total;
}

const LEGS = {
  vector: [{ id: "mem-vector", updatedAt: "2026-01-01T00:00:00.000Z" }],
  bm25: [{ id: "mem-bm25", updatedAt: "2026-01-02T00:00:00.000Z" }],
  fused: [{ id: "mem-fused", updatedAt: "2026-01-03T00:00:00.000Z" }],
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flair-trace-"));
  process.env.ROOTPATH = root;
  delete process.env.FLAIR_SEARCH_TRACE;
  delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
  _setSearchTraceWriteForTests(null);
  _resetSearchTraceForTests();
});

afterEach(() => {
  _setSearchTraceWriteForTests(null);
  _setSearchTraceWorkerIdForTests(null);
  _resetSearchTraceForTests();
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
  delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
  rmSync(root, { recursive: true, force: true });
});

describe("flair#3405 — search trace availability", () => {
  test("the marker alone does not enable tracing: no session, no directory, no key", () => {
    marker();
    expect(traceSession()).toBeNull();
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
  });

  test("a non-enabling value does not enable tracing: no session, no directory, no key", () => {
    process.env.FLAIR_SEARCH_TRACE = "0";
    _resetSearchTraceForTests();
    marker();
    expect(traceSession()).toBeNull();
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
  });

  test("available without the marker: no session, no directory, no key", () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    expect(traceSession()).toBeNull();
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
  });

  test("removing the marker stops an existing session at its next record", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const live = traceSession("first query");
    expect(live).not.toBeNull();
    live!.record({ returned: [], abstained: false, guarded: false });
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").length > 0)).toBe(true);
    const before = readOrNull(paths.linePath) ?? "";

    // A fresh session is not even created without the marker.
    renameSync(join(root, SEARCH_TRACE_MARKER), join(root, "moved.on"));
    expect(traceSession("second query")).toBeNull();

    // And the existing session refuses to append.
    live!.record({ returned: ["late"], abstained: false, guarded: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(readOrNull(paths.linePath)).toBe(before);
  });
});

describe("flair#3405 — search trace writer", () => {
  test("writes the documented fields and stores this fixture's distinctive query token separately", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const query = "distinctive-query-token-3405";
    const session = traceSession(query);
    expect(session).not.toBeNull();
    session!.captureLegs(LEGS);
    const ret = session!.record({ returned: ["mem-fused"], abstained: false, guarded: false });
    expect(ret).toBeUndefined();

    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\n"))).toBe(true);
    const lineText = readOrNull(paths.linePath) ?? "";
    const line = JSON.parse(lineText.trim().split("\n")[0]!);

    expect(line.schemaVersion).toBe(1);
    expect("buildCommit" in line).toBe(true);
    expect(line.retrievalMode).toBe("hybrid");
    expect(typeof line.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(line.timestamp))).toBe(false);
    expect(line.path).toBe("rest");
    expect(line.agentId).toBe("agent-a");
    expect(line.filters.limit).toBe(5);
    expect(line.qh).toMatch(/^[0-9a-f]{64}$/);
    expect(line.legs.vector[0]).toEqual({ id: "mem-vector", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(line.legs.bm25[0].id).toBe("mem-bm25");
    expect(line.legs.fused[0].id).toBe("mem-fused");
    expect(line.returned).toEqual(["mem-fused"]);
    expect(line.abstained).toBe(false);
    expect(line.guarded).toBe(false);
    expect(lineText).not.toContain(query);

    const files = listOrNull(join(root, SEARCH_TRACE_DIR)) ?? [];
    expect(files).toContain(SEARCH_TRACE_KEY_FILE);
    const queryFile = files.find((f) => f.endsWith(".query.jsonl"));
    expect(queryFile).toBeTruthy();
    const queryLines = (readOrNull(join(root, SEARCH_TRACE_DIR, queryFile!)) ?? "").trim().split("\n");
    const qEntry = JSON.parse(queryLines[0]!);
    expect(qEntry.qh).toBe(line.qh);
    expect(qEntry.text).toBe(query);
    expect(qEntry.queryTruncated).toBe(false);
  });

  test("one overflow reports one drop in memory and on disk", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("buffer query")!;
    for (let i = 0; i < SEARCH_TRACE_BUFFER_MAX + 1; i++) {
      session.record({ returned: [], abstained: false, guarded: false });
    }
    expect(_searchTraceStatsForTests().dropped).toBe(1);
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").length > 0)).toBe(true);
    const lines = parseLines(paths.linePath);
    const dropMarkers = lines.filter((l) => l.kind === "dropped");
    expect(dropMarkers.length).toBe(1);
    expect(dropMarkers[0].dropped).toBe(1);
  });

  test("after a fitting pair, overflow produces one terminal marker per file and stops writing", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    const cap = 400;
    const session = traceSession("cap query")!;
    for (let i = 0; i < 20; i++) {
      session.record({ returned: [`returned-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\"cap\""))).toBe(true);
    const first = readOrNull(paths.linePath) ?? "";
    const firstQuery = readOrNull(paths.queryPath) ?? "";
    const lines = parseLines(paths.linePath);
    const queryEntries = parseLines(paths.queryPath);
    expect(lines.filter((l) => l.kind === "cap").length).toBe(1);
    expect(queryEntries.filter((l) => l.kind === "cap").length).toBe(1);
    expect(lines[lines.length - 1].marker).toBe("byte-cap-reached");
    // Entries stay within the cap in BOTH files; a pair fits, so both are > 0.
    expect(nonMarkerBytes(first)).toBeGreaterThan(0);
    expect(nonMarkerBytes(first)).toBeLessThanOrEqual(cap);
    expect(nonMarkerBytes(firstQuery)).toBeGreaterThan(0);
    expect(nonMarkerBytes(firstQuery)).toBeLessThanOrEqual(cap);
    expect(_searchTraceStatsForTests().stopped).toBe(true);

    session.record({ returned: ["after-cap"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    expect(readOrNull(paths.linePath)).toBe(first);
    expect(readOrNull(paths.queryPath)).toBe(firstQuery);
    expect(parseLines(paths.linePath).filter((l) => l.kind === "cap").length).toBe(1);
  });

  test("one injected write failure is counted once and stops the worker", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 2) return length - 1; // the first JSONL line: a short write
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("short line query")!;
    session.record({ returned: ["partial"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const stats = _searchTraceStatsForTests();
    expect(stats.errors).toBe(1);
    expect(stats.stopped).toBe(true);
    const paths = _searchTracePathsForTests();
    // The failed write rolled back; only the error marker line remains.
    const lines = parseLines(paths.linePath);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("error");
    expect(lines[0].marker).toBe("write-error");
  });

  test("a file where the trace directory belongs is refused, without throwing", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    // A FILE where the trace directory should be is not a real directory.
    writeFileSync(join(root, SEARCH_TRACE_DIR), "not a directory");
    let session: ReturnType<typeof traceSession> = null;
    const lines = await collectStderr(async () => {
      session = traceSession("error query");
      expect(() => session!.record({ returned: [], abstained: false, guarded: false })).not.toThrow();
      expect(await waitFor(() => _searchTraceStatsForTests().stopped)).toBe(true);
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(join(root, SEARCH_TRACE_DIR));
    const after = _searchTraceStatsForTests();
    expect(after.refused).toBe(true);
    expect(after.errors).toBe(0);
    // The refusal is recorded once, not retried per search.
    session!.record({ returned: [], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(readFileSync(join(root, SEARCH_TRACE_DIR), "utf8")).toBe("not a directory");
  });

  test("an existing key that is not 32 bytes is refused and left untouched", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const shortKey = Buffer.from("12345");
    // Create the directory and a 5-byte key before the writer starts.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), shortKey, { mode: 0o600 });

    const stderrLines = await collectStderr(async () => {
      const session = traceSession("short key query")!;
      session.record({ returned: [], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
    });
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain(SEARCH_TRACE_KEY_FILE);
    const stats = _searchTraceStatsForTests();
    expect(stats.refused).toBe(true);
    expect(stats.errors).toBe(0);
    expect(stats.stopped).toBe(true);
    expect(readFileSync(join(dir, SEARCH_TRACE_KEY_FILE))).toEqual(shortKey);
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("a short key write publishes nothing and counts one error", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    _setSearchTraceWriteForTests((_fd, _buffer, _offset, length) => Math.floor(length / 2));
    const session = traceSession("short key publish")!;
    session.record({ returned: [], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const stats = _searchTraceStatsForTests();
    expect(stats.errors).toBe(1);
    expect(stats.stopped).toBe(true);
    expect(readOrNull(join(root, SEARCH_TRACE_DIR, SEARCH_TRACE_KEY_FILE))).toBeNull();
    // Only the counted failure marker may follow; no trace entry was written.
    const lines = parseLines(join(root, SEARCH_TRACE_DIR, listOrNull(join(root, SEARCH_TRACE_DIR))![0]!));
    expect(lines.filter((l) => l.kind === undefined)).toEqual([]);
  });

  test("a losing writer and a subsequent reader use the simulated publisher's key", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const published = Buffer.alloc(32, 7);
    let injected = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (!injected) {
        injected = true;
        // Another writer publishes its complete key while this one writes its
        // temp file, so the exclusive link below fails with EEXIST.
        writeFileSync(join(root, SEARCH_TRACE_DIR, SEARCH_TRACE_KEY_FILE), published, { mode: 0o600 });
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const loser = traceSession("loser query")!;
    loser.record({ returned: ["first"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    expect(injected).toBe(true);
    expect(_searchTraceStatsForTests().errors).toBe(0);

    const loserPaths = _searchTracePathsForTests();
    const loserLine = parseLines(loserPaths.linePath)[0]!;
    expect(loserLine.qh).toBe(createHmac("sha256", published).update("loser query").digest("hex"));

    // Move the losing writer's files aside because the next writer's estimated
    // start time may coincide.
    renameSync(loserPaths.linePath, join(root, SEARCH_TRACE_DIR, "loser.jsonl"));
    renameSync(loserPaths.queryPath, join(root, SEARCH_TRACE_DIR, "loser.query.jsonl"));

    // A subsequent reader uses the published key.
    _setSearchTraceWriteForTests(null);
    _resetSearchTraceForTests();
    const winner = traceSession("winner query")!;
    winner.record({ returned: ["second"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const winnerLine = parseLines(_searchTracePathsForTests().linePath)[0]!;
    expect(winnerLine.returned).toEqual(["second"]);
    expect(winnerLine.qh).toBe(createHmac("sha256", published).update("winner query").digest("hex"));
    expect(readFileSync(join(root, SEARCH_TRACE_DIR, SEARCH_TRACE_KEY_FILE))).toEqual(published);
  });

  test("the marker is checked before each line/query pair, so a mid-flush removal stops the rest", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      // key, line 1, query 1 → remove the marker while pair 1 is being written.
      if (calls === 3) rmSync(join(root, SEARCH_TRACE_MARKER));
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("pair query")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    session.record({ returned: ["second"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    expect(lines.length).toBe(1);
    expect(lines[0].returned).toEqual(["first"]);
    const queries = parseLines(paths.queryPath);
    expect(queries.length).toBe(1);
  });

  test("a line that would exceed the remaining capacity writes the cap marker to both files", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "700";
    _resetSearchTraceForTests();
    marker();
    const cap = 700;
    const session = traceSession("cap line query")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`line-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\"cap\""))).toBe(true);

    const lineEntries = parseLines(paths.linePath);
    const queryEntries = parseLines(paths.queryPath);
    expect(lineEntries[lineEntries.length - 1].kind).toBe("cap");
    expect(queryEntries[queryEntries.length - 1].kind).toBe("cap");
    // The lines written before the marker match the query entries written
    // before it.
    const realLinesWritten = lineEntries.filter((l) => l.kind === undefined);
    const realQueriesWritten = queryEntries.filter((l) => l.kind === undefined);
    expect(realLinesWritten.length).toBe(realQueriesWritten.length);
    expect(realLinesWritten.map((l) => l.qh)).toEqual(realQueriesWritten.map((q) => q.qh));
    expect(nonMarkerBytes(readOrNull(paths.linePath) ?? "")).toBeGreaterThan(0);
    expect(nonMarkerBytes(readOrNull(paths.linePath) ?? "")).toBeLessThanOrEqual(cap);
    expect(nonMarkerBytes(readOrNull(paths.queryPath) ?? "")).toBeGreaterThan(0);
    expect(nonMarkerBytes(readOrNull(paths.queryPath) ?? "")).toBeLessThanOrEqual(cap);
  });

  test("a query entry that would exceed the remaining capacity writes the cap marker to both files", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "3000";
    _resetSearchTraceForTests();
    marker();
    const cap = 3000;
    const session = traceSession("q".repeat(2000))!;
    for (let i = 0; i < 3; i++) {
      session.record({ returned: [`query-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\"cap\""))).toBe(true);
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);

    const lineEntries = parseLines(paths.linePath);
    const queryEntries = parseLines(paths.queryPath);
    expect(queryEntries[queryEntries.length - 1].kind).toBe("cap");
    expect(lineEntries[lineEntries.length - 1].kind).toBe("cap");
    // No line was written without its query entry.
    expect(lineEntries.filter((l) => l.kind === undefined).length).toBe(
      queryEntries.filter((q) => q.kind === undefined).length,
    );
    expect(nonMarkerBytes(readOrNull(paths.linePath) ?? "")).toBeGreaterThan(0);
    expect(nonMarkerBytes(readOrNull(paths.linePath) ?? "")).toBeLessThanOrEqual(cap);
    expect(nonMarkerBytes(readOrNull(paths.queryPath) ?? "")).toBeGreaterThan(0);
    expect(nonMarkerBytes(readOrNull(paths.queryPath) ?? "")).toBeLessThanOrEqual(cap);
  });

  test("a query longer than the limit is stored truncated", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();

    const long = "L".repeat(QUERY_TEXT_MAX_CHARS + 1);
    const longSession = traceSession(long)!;
    longSession.record({ returned: [], abstained: false, guarded: false });
    const longPaths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(longPaths.queryPath) ?? "").includes("\n"))).toBe(true);
    const longEntry = JSON.parse((readOrNull(longPaths.queryPath) ?? "").trim().split("\n")[0]!);
    expect(longEntry.text.length).toBe(QUERY_TEXT_MAX_CHARS);
    expect(longEntry.queryTruncated).toBe(true);
  });

  test("a query within the limit is stored whole", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("short query text")!;
    session.record({ returned: [], abstained: false, guarded: false });
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\n"))).toBe(true);
    const entry = JSON.parse((readOrNull(paths.queryPath) ?? "").trim().split("\n")[0]!);
    expect(entry.text).toBe("short query text");
    expect(entry.queryTruncated).toBe(false);
  });

  test("a pre-existing temp key pathname survives and no record is written", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // This worker's own temp key name already exists; it is not this worker's
    // file, so it must be left in place.
    const tempPath = join(dir, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.${threadId}.tmp`);
    writeFileSync(tempPath, "owned by someone else");

    const session = traceSession("preexisting temp")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    expect(readFileSync(tempPath, "utf8")).toBe("owned by someone else");
    const lines = listOrNull(dir)!.filter((f) => f.endsWith(".jsonl")).flatMap((f) => parseLines(join(dir, f)));
    expect(lines.filter((l) => l.kind === undefined)).toEqual([]);
    expect(_searchTraceStatsForTests().errors).toBe(1);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  test("a directory at the key path is refused and no temp file is created", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A directory at the key path fails the read for every uid, root included.
    mkdirSync(join(dir, SEARCH_TRACE_KEY_FILE));
    let keyWrites = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (length === 32) keyWrites += 1;
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("unreadable key")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    // No key-creation attempt and no trace file of any kind.
    expect(keyWrites).toBe(0);
    expect(listOrNull(dir)!.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(listOrNull(dir)!.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(_searchTraceStatsForTests().errors).toBe(0);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  test("a malformed key published by a competing writer is refused and left untouched", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const malformed = Buffer.from("12345");
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      // The competing writer publishes its key while this one writes its temp.
      writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), malformed, { mode: 0o600 });
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("malformed published")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    expect(readFileSync(join(dir, SEARCH_TRACE_KEY_FILE))).toEqual(malformed);
    expect(listOrNull(dir)!.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(listOrNull(dir)!.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(_searchTraceStatsForTests().errors).toBe(0);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  test("a marker removed during a failed pair leaves no error marker and counts the error", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      // key, line 1, query 1: remove the marker as this pair's second half fails.
      if (calls === 3) {
        rmSync(join(root, SEARCH_TRACE_MARKER));
        const half = Math.floor(length / 2);
        writeSync(fd, buffer as Uint8Array, offset, half);
        return half;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("marker gone mid-write")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    expect(lines.length).toBe(1);
    expect(lines[0].returned).toEqual(["first"]);
    expect(lines.every((l) => l.kind === undefined)).toBe(true);
    expect(_searchTraceStatsForTests().errors).toBe(1);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  for (const failRollback of [false, true]) {
    test(`a short second line (rollback fails = ${failRollback})`, async () => {
      process.env.FLAIR_SEARCH_TRACE = "1";
      _resetSearchTraceForTests();
      marker();
      let calls = 0;
      _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
        calls += 1;
        // key, line 1, query 1, then a short write on line 2.
        if (calls === 4) {
          const part = failRollback ? 1 : length - 17;
          writeSync(fd, buffer as Uint8Array, offset, part);
          return part;
        }
        return writeSync(fd, buffer as Uint8Array, offset, length);
      }, failRollback ? () => { throw new Error("truncate failed"); } : undefined);

      const session = traceSession("partial pair query")!;
      session.record({ returned: ["first"], abstained: false, guarded: false });
      session.record({ returned: ["second"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();

      const paths = _searchTracePathsForTests();
      if (failRollback) {
        const [first, ...tail] = readFileSync(paths.linePath, "utf8").split("\n");
        expect(JSON.parse(first!).returned).toEqual(["first"]);
        expect(tail).toEqual(["{"]);
        expect(_searchTraceStatsForTests()).toMatchObject({
          errors: 1, stopped: true, pending: 0,
        });
        return;
      }
      // Every complete line parses: the first pair, then the error marker alone.
      const lines = parseLines(paths.linePath);
      expect(lines.length).toBe(2);
      expect(lines[0].returned).toEqual(["first"]);
      expect(lines[0].kind).toBeUndefined();
      expect(lines[1].kind).toBe("error");
      expect(lines[1].marker).toBe("write-error");
      const queries = parseLines(paths.queryPath);
      expect(queries.length).toBe(1);
      expect(queries[0].qh).toBe(lines[0].qh);
      expect(_searchTraceStatsForTests().errors).toBe(1);
    });
  }

  test("three overflows retain a full batch and report three drops", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("drop count query")!;
    for (let i = 0; i < SEARCH_TRACE_BUFFER_MAX; i++) {
      session.record({ returned: [], abstained: false, guarded: false });
    }
    for (let i = 0; i < 3; i++) {
      session.record({ returned: [], abstained: false, guarded: false });
    }
    expect(_searchTraceStatsForTests().pending).toBe(SEARCH_TRACE_BUFFER_MAX);
    expect(_searchTraceStatsForTests().dropped).toBe(3);
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const markerLine = parseLines(paths.linePath).find((l) => l.kind === "dropped");
    expect(markerLine).toBeTruthy();
    expect(markerLine.dropped).toBe(3);
    expect(parseLines(paths.linePath).filter(l => l.kind === undefined))
      .toHaveLength(SEARCH_TRACE_BUFFER_MAX);
    expect(parseLines(paths.queryPath)).toHaveLength(SEARCH_TRACE_BUFFER_MAX);
  });

  test("a failed cap-marker line write is counted and leaves no pending work", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    let failed = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (!failed && Buffer.from(buffer as Uint8Array).toString().includes("byte-cap-reached")) {
        failed = true;
        return 0;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("cap line failure")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`c-${i}`], abstained: false, guarded: false });
    }
    await _searchTraceFlushForTests();

    expect(failed).toBe(true);
    expect(_searchTraceStatsForTests().errors).toBe(1);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
    expect(_searchTraceStatsForTests().pending).toBe(0);
  });

  test("a failed cap-marker query write is counted and leaves no pending work", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    let capWrites = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (Buffer.from(buffer as Uint8Array).toString().includes("byte-cap-reached")) {
        capWrites += 1;
        if (capWrites === 2) return 0;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("cap query failure")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`c-${i}`], abstained: false, guarded: false });
    }
    await _searchTraceFlushForTests();

    expect(capWrites).toBe(2);
    expect(_searchTraceStatsForTests().errors).toBe(1);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
    expect(_searchTraceStatsForTests().pending).toBe(0);
  });

  test("marker removal blocks another record and discards queued work before file creation", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("queued then unmarked")!;
    session.record({ returned: [], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().pending).toBe(1);
    renameSync(join(root, SEARCH_TRACE_MARKER), join(root, "moved.on"));
    session.record({ returned: ["late"], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().pending).toBe(1);

    await _searchTraceFlushForTests();
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(readdirSync(root)).toEqual(["moved.on"]);
  });

  test("two supplied worker IDs appear in distinct line and query basenames", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();

    _setSearchTraceWorkerIdForTests(9001);
    const first = traceSession("worker one")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const firstPaths = _searchTracePathsForTests();

    _resetSearchTraceForTests();
    _setSearchTraceWorkerIdForTests(9002);
    const second = traceSession("worker two")!;
    second.record({ returned: ["two"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const secondPaths = _searchTracePathsForTests();

    expect(basename(firstPaths.linePath)).toContain("-9001");
    expect(basename(firstPaths.queryPath)).toContain("-9001");
    expect(basename(secondPaths.linePath)).toContain("-9002");
    expect(basename(secondPaths.queryPath)).toContain("-9002");
    expect(basename(firstPaths.linePath)).not.toBe(basename(secondPaths.linePath));
    expect(basename(firstPaths.queryPath)).not.toBe(basename(secondPaths.queryPath));
  });
});

describe("flair#3405 — the writer refuses links and aliases", () => {
  /** A validated key this worker can read, so only the case under test refuses. */
  function seedKey(dir: string): Buffer {
    const key = Buffer.alloc(32, 9);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), key, { mode: 0o600 });
    return key;
  }

  function treeHash(dir: string): string {
    const parts: string[] = [];
    for (const name of readdirSync(dir).sort()) {
      const st = lstatSync(join(dir, name));
      if (st.isFile()) parts.push(`${name}:${st.size}:${readFileSync(join(dir, name)).toString("base64")}`);
      else parts.push(`${name}:${st.mode}`);
    }
    return parts.join("|");
  }

  async function runRefused(q = "refused query"): Promise<{ stderr: string[]; paths: ReturnType<typeof _searchTracePathsForTests> }> {
    const session = traceSession(q);
    expect(session).not.toBeNull();
    session!.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());
    const stats = _searchTraceStatsForTests();
    expect(stats.refused).toBe(true);
    expect(stats.errors).toBe(0);
    expect(stats.stopped).toBe(true);
    return { stderr, paths: _searchTracePathsForTests() };
  }

  test("a symbolic-link switch file is refused, with nothing created", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    const target = join(root, "switch-target");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, join(root, SEARCH_TRACE_MARKER));

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(join(root, SEARCH_TRACE_MARKER));
    expect(stderr[0]).toContain("switch file must be a regular file");
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
  });

  test("a symbolic-link search-trace directory is refused and its target is untouched", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const target = join(root, "stored");
    seedKey(target);
    writeFileSync(join(target, "sentinel.txt"), "keep me\n", { mode: 0o600 });
    const before = treeHash(target);
    symlinkSync(target, join(root, SEARCH_TRACE_DIR), "dir");

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(join(root, SEARCH_TRACE_DIR));
    expect(stderr[0]).toContain("real directory");
    expect(treeHash(target)).toBe(before);
    expect(lsLink(join(root, SEARCH_TRACE_DIR))).toBe(true);
  });

  test("a search-trace directory writable by group or others is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    chmodSync(dir, 0o750);

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(dir);
    expect(stderr[0]).toContain("group or other");
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("a search-trace directory owned by another user is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const realGetuid = process.getuid;
    const self = typeof realGetuid === "function" ? realGetuid.call(process) : 1000;
    try {
      process.getuid = (() => self + 424242) as typeof process.getuid;
      const { stderr } = await runRefused();
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain(dir);
      expect(stderr[0]).toContain("owned by the process user");
    } finally {
      process.getuid = realGetuid;
    }
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("an output file that is a symbolic link is refused and its target is untouched", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const paths = _searchTracePathsForTests();
    const target = join(root, "output-target");
    writeFileSync(target, "unchanged\n", { mode: 0o600 });
    symlinkSync(target, paths.linePath);

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(paths.linePath);
    expect(stderr[0]).toContain("symbolic link");
    expect(readFileSync(target, "utf8")).toBe("unchanged\n");
    expect(existsSync(paths.queryPath)).toBe(false);
  });

  test("an output file with a second hard link is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const first = traceSession("first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const before = readFileSync(paths.linePath, "utf8");
    const beforeQuery = readFileSync(paths.queryPath, "utf8");
    linkSync(paths.linePath, join(dir, "alias.jsonl"));
    expect(lstatSync(paths.linePath).nlink).toBe(2);

    const { stderr } = await runRefused("second");
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(paths.linePath);
    expect(stderr[0]).toContain("exactly one link");
    expect(readFileSync(paths.linePath, "utf8")).toBe(before);
    expect(readFileSync(paths.queryPath, "utf8")).toBe(beforeQuery);
  });

  test("an output path replaced by a symbolic link before an append is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const first = traceSession("first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const target = join(root, "append-target");
    writeFileSync(target, "unchanged\n", { mode: 0o600 });
    rmSync(paths.linePath);
    symlinkSync(target, paths.linePath);

    const { stderr } = await runRefused("second");
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(paths.linePath);
    expect(stderr[0]).toContain("symbolic link");
    expect(readFileSync(target, "utf8")).toBe("unchanged\n");
  });

  test("a query output file with a second hard link refuses the whole pair", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const first = traceSession("first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const beforeLine = readFileSync(paths.linePath, "utf8");
    const beforeQuery = readFileSync(paths.queryPath, "utf8");
    linkSync(paths.queryPath, join(dir, "query-alias.jsonl"));

    const { stderr } = await runRefused("second");
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(paths.queryPath);
    expect(stderr[0]).toContain("exactly one link");
    expect(readFileSync(paths.linePath, "utf8")).toBe(beforeLine);
    expect(readFileSync(paths.queryPath, "utf8")).toBe(beforeQuery);
  });

  test("an output file deleted after its first flush is refused, not re-created", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    const first = traceSession("first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const beforeQuery = readFileSync(paths.queryPath, "utf8");
    rmSync(paths.linePath);

    const { stderr } = await runRefused("second");
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(paths.linePath);
    expect(stderr[0]).toContain("missing");
    expect(existsSync(paths.linePath)).toBe(false);
    expect(readFileSync(paths.queryPath, "utf8")).toBe(beforeQuery);
  });

  test("a key file that is a symbolic link is refused and its target is untouched", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const target = join(root, "key-target");
    const key = Buffer.alloc(32, 3);
    writeFileSync(target, key, { mode: 0o600 });
    symlinkSync(target, join(dir, SEARCH_TRACE_KEY_FILE));

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(join(dir, SEARCH_TRACE_KEY_FILE));
    expect(stderr[0]).toContain("symbolic link");
    expect(readFileSync(target)).toEqual(key);
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("a key file that is not 32 bytes is refused, with no marker", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), Buffer.from("short"), { mode: 0o600 });

    const { stderr } = await runRefused();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(join(dir, SEARCH_TRACE_KEY_FILE));
    expect(stderr[0]).toContain("exactly 32 bytes");
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });
});

function lsLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

describe("flair#3405 — refusals leave the key and output rules alone", () => {
  test("a crashed-publication temp key with a hard link to the key does not refuse", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const key = Buffer.alloc(32, 7);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), key, { mode: 0o600 });
    const tempPath = join(dir, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.${threadId}.tmp`);
    linkSync(join(dir, SEARCH_TRACE_KEY_FILE), tempPath);

    const session = traceSession("temp leftover")!;
    session.record({ returned: ["one"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());
    expect(stderr).toEqual([]);
    const stats = _searchTraceStatsForTests();
    expect(stats.refused).toBe(false);
    expect(stats.errors).toBe(0);
    expect(parseLines(_searchTracePathsForTests().linePath).filter((l) => l.kind === undefined)).toHaveLength(1);
    expect(existsSync(tempPath)).toBe(true);
  });

  test("a zero-byte file from a failed first write is appended to, not re-created", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 2) return length - 1; // the first output line is short
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("failed first write")!;
    session.record({ returned: ["partial"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    const stats = _searchTraceStatsForTests();
    expect(stats.errors).toBe(1);
    expect(stats.refused).toBe(false);
    const lines = parseLines(_searchTracePathsForTests().linePath);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("error");
    expect(lines[0].marker).toBe("write-error");
  });

  test("an ENOSPC-style write failure keeps the error marker, with no refusal line", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let failedOnce = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (!failedOnce) {
        failedOnce = true;
        const err = new Error("no space left on device") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });
    const session = traceSession("full disk")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    const stats = _searchTraceStatsForTests();
    expect(stderr).toEqual([]);
    expect(stats.refused).toBe(false);
    expect(stats.errors).toBe(1);
    expect(stats.stopped).toBe(true);
    const lines = parseLines(_searchTracePathsForTests().linePath);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("error");
  });
});
