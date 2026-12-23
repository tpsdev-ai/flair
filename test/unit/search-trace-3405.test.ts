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
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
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
  _searchTraceSettingsForTests,
  _searchTraceStatsForTests,
  _setSearchTraceFsForTests,
  _setSearchTraceMkdirForTests,
  _setSearchTraceNoFollowForTests,
  _setSearchTraceWriteForTests,
  _setSearchTraceWorkerIdForTests,
  QUERY_TEXT_MAX_CHARS,
  SEARCH_TRACE_BUFFER_MAX,
  SEARCH_TRACE_DEFAULT_MAX_BYTES,
  SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES,
  SEARCH_TRACE_DEFAULT_WINDOW_HOURS,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_KEY_FILE,
  SEARCH_TRACE_MARKER,
  SEARCH_TRACE_MAX_TOTAL_BYTES_ENV,
  SEARCH_TRACE_WINDOW_HOURS_ENV,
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

/** Capture raw stderr text written while `fn` runs. */
async function collectStderrText(fn: () => void | Promise<void>): Promise<string> {
  let text = "";
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any) => { text += String(chunk); return true; }) as any;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return text;
}

/** Capture stderr as physical lines, not write calls. */
async function collectStderr(fn: () => void | Promise<void>): Promise<string[]> {
  const text = await collectStderrText(fn);
  const parts = text.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** Assert one refusal diagnostic, naming the checked path and the rule. */
function expectRefusal(lines: string[], path: string, rule: string): void {
  expect(lines).toHaveLength(1);
  expect(lines[0]).toBe(`search-trace: refusing to trace ${path}: ${rule}`);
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
  delete process.env[SEARCH_TRACE_WINDOW_HOURS_ENV];
  delete process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV];
  _setSearchTraceWriteForTests(null);
  _resetSearchTraceForTests();
});

afterEach(() => {
  _setSearchTraceWriteForTests(null);
  _setSearchTraceWorkerIdForTests(null);
  _setSearchTraceMkdirForTests(null);
  _resetSearchTraceForTests();
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
  delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
  delete process.env[SEARCH_TRACE_WINDOW_HOURS_ENV];
  delete process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV];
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
    expectRefusal(lines, join(root, SEARCH_TRACE_DIR), "the trace directory must be a real directory");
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
    expectRefusal(stderrLines, join(dir, SEARCH_TRACE_KEY_FILE), "the key must be exactly 32 bytes (found 5)");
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

  test("the switch is checked before each line/query pair, so aging it past the window after the first pair stops the rest", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      // key, line 1, query 1 → age the switch past the window after the first
      // query append.
      const written = writeSync(fd, buffer as Uint8Array, offset, length);
      if (calls === 3) {
        const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
        utimesSync(join(root, SEARCH_TRACE_MARKER), old, old);
      }
      return written;
    });
    const session = traceSession("pair query")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    session.record({ returned: ["second"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    expect(lines.length).toBe(1);
    expect(lines[0].returned).toEqual(["first"]);
    expect(parseLines(paths.queryPath).length).toBe(1);
    expect(_searchTraceStatsForTests().stopped).toBe(false);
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

  test("the per-file cap applies to entry bytes exactly: an entry whose bytes equal the cap is written, one byte less writes the cap markers", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    const dir = join(root, SEARCH_TRACE_DIR);

    async function measureEntry(q: string): Promise<{ line: number; query: number }> {
      _resetSearchTraceForTests();
      rmSync(dir, { recursive: true, force: true });
      marker();
      delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
      const probe = traceSession(q)!;
      probe.record({ returned: ["x"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      const paths = _searchTracePathsForTests();
      return {
        line: Buffer.byteLength(readOrNull(paths.linePath) ?? ""),
        query: Buffer.byteLength(readOrNull(paths.queryPath) ?? ""),
      };
    }

    async function writeOneAtCap(q: string, cap: number) {
      _resetSearchTraceForTests();
      rmSync(dir, { recursive: true, force: true });
      marker();
      process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = String(cap);
      const session = traceSession(q)!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      expect(stderr).toEqual([]);
      const paths = _searchTracePathsForTests();
      return { lines: parseLines(paths.linePath), queries: parseLines(paths.queryPath) };
    }

    for (const [label, q] of [
      ["line-dominant", "short cap query"],
      ["query-dominant", "q".repeat(2000)],
    ] as const) {
      const sizes = await measureEntry(q);
      const dominant = label === "line-dominant" ? sizes.line : sizes.query;
      const other = label === "line-dominant" ? sizes.query : sizes.line;
      expect(dominant).toBeGreaterThan(other);

      const fitting = await writeOneAtCap(q, dominant);
      expect(fitting.lines.filter((l) => l.kind === undefined)).toHaveLength(1);
      expect(fitting.queries.filter((l) => l.kind === undefined)).toHaveLength(1);
      expect(fitting.lines.some((l) => l.kind === "cap")).toBe(false);

      const short = await writeOneAtCap(q, dominant - 1);
      expect(short.lines.filter((l) => l.kind === undefined)).toHaveLength(0);
      expect(short.queries.filter((l) => l.kind === undefined)).toHaveLength(0);
      expect(short.lines.some((l) => l.kind === "cap")).toBe(true);
      expect(short.queries.some((l) => l.kind === "cap")).toBe(true);
    }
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
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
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
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    // No key-creation attempt and no trace file of any kind.
    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "every entry in the trace directory must be a regular file");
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
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "the key must be exactly 32 bytes (found 5)");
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
  /** A validated 32-byte key at the trace key path, for cases that reach the key check. */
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
    expectRefusal(stderr, join(root, SEARCH_TRACE_MARKER), "the switch file must be a regular file");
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
    expectRefusal(stderr, join(root, SEARCH_TRACE_DIR), "the trace directory must be a real directory");
    expect(treeHash(target)).toBe(before);
    expect(lsLink(join(root, SEARCH_TRACE_DIR))).toBe(true);
  });

  test("a search-trace directory with group permission bits is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    seedKey(dir);
    chmodSync(dir, 0o750);

    const { stderr } = await runRefused();
    expectRefusal(stderr, dir, "the trace directory must not grant group or other access");
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("U4 a regular switch with a second hard link still traces", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    linkSync(join(root, SEARCH_TRACE_MARKER), join(root, "switch-alias"));
    expect(lstatSync(join(root, SEARCH_TRACE_MARKER)).nlink).toBe(2);

    const session = traceSession("hard-linked switch query")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    const paths = _searchTracePathsForTests();
    expect(stderr).toEqual([]);
    expect(parseLines(paths.linePath)).toHaveLength(1);
    expect(parseLines(paths.queryPath)).toHaveLength(1);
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
      expectRefusal(stderr, dir, "the trace directory must be owned by the process user");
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
    expectRefusal(stderr, paths.linePath, "every entry in the trace directory must be a regular file");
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
    expectRefusal(stderr, paths.linePath, "the trace file must have exactly one link");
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
    expectRefusal(stderr, paths.linePath, "the output file must not be a symbolic link");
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
    expectRefusal(stderr, paths.queryPath, "the trace file must have exactly one link");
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
    expectRefusal(stderr, paths.linePath, "the output file is missing and is not re-created");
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
    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "every entry in the trace directory must be a regular file");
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
    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "the key must be exactly 32 bytes (found 5)");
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

describe("flair#3405 — descriptors, diagnostics and the directory race", () => {
  function enable(): void {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
  }

  function seedDir(): string {
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  function seedKey(dir: string, bytes = Buffer.alloc(32, 9), mode = 0o600): Buffer {
    writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), bytes, { mode });
    chmodSync(join(dir, SEARCH_TRACE_KEY_FILE), mode);
    return bytes;
  }

  /** Run `fn` with the real uid for the first `passingCalls` checks, then a foreign one. */
  async function withGetuidAfter<T>(passingCalls: number, fn: () => Promise<T>): Promise<T> {
    const real = process.getuid;
    if (typeof real !== "function") throw new Error("process.getuid is unavailable");
    const self = real.call(process);
    let calls = 0;
    process.getuid = (() => {
      const seen = calls;
      calls += 1;
      return seen < passingCalls ? self : self + 424242;
    }) as typeof process.getuid;
    try {
      return await fn();
    } finally {
      process.getuid = real;
    }
  }

  async function writeOne(q: string): Promise<string[]> {
    const session = traceSession(q)!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    return collectStderr(() => _searchTraceFlushForTests());
  }

  test("T1 the directory refusal names the checked directory and the rule, with no key seeded", async () => {
    enable();
    const dir = seedDir();
    const stderr = await withGetuidAfter(0, () => writeOne("directory owner query"));

    expectRefusal(stderr, dir, "the trace directory must be owned by the process user");
    // No key was seeded, and the refusal stopped the flush before creating one.
    expect(readdirSync(dir)).toEqual([]);
  });

  test("T2 a key owned by another user is refused after the directory check passes", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const stderr = await withGetuidAfter(1, () => writeOne("key owner query"));

    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "the trace file must be owned by the process user");
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  for (const [label, mode] of [["group", 0o640], ["other", 0o604]] as const) {
    test(`T2 a key with ${label} permission bits is refused`, async () => {
      enable();
      const dir = seedDir();
      seedKey(dir, Buffer.alloc(32, 9), mode);
      const stderr = await writeOne(`key ${label} query`);

      expectRefusal(
        stderr,
        join(dir, SEARCH_TRACE_KEY_FILE),
        "the trace file must not grant group or other access",
      );
      expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
    });
  }

  test("T2 a key longer than 32 bytes is rejected without a trace file", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir, Buffer.alloc(64, 4));
    const stderr = await writeOne("long key query");

    expectRefusal(stderr, join(dir, SEARCH_TRACE_KEY_FILE), "the key must be exactly 32 bytes (found 64)");
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("T2 a line output owned by another user is refused on the next flush", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("line owner first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const before = readFileSync(paths.linePath, "utf8");

    const stderr = await withGetuidAfter(1, () => writeOne("line owner second"));

    expectRefusal(stderr, paths.linePath, "the trace file must be owned by the process user");
    expect(readFileSync(paths.linePath, "utf8")).toBe(before);
  });

  for (const [label, mode] of [["group", 0o640], ["other", 0o604]] as const) {
    test(`T2 a line output with ${label} permission bits is refused on the next flush`, async () => {
      enable();
      const dir = seedDir();
      seedKey(dir);
      const first = traceSession(`line ${label} first`)!;
      first.record({ returned: ["one"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      const paths = _searchTracePathsForTests();
      const before = readFileSync(paths.linePath, "utf8");
      chmodSync(paths.linePath, mode);

      const stderr = await writeOne(`line ${label} second`);
      expectRefusal(stderr, paths.linePath, "the trace file must not grant group or other access");
      expect(readFileSync(paths.linePath, "utf8")).toBe(before);
    });
  }

  test("T2 a query output owned by another user is refused on the next flush", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("query owner first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const before = readFileSync(paths.queryPath, "utf8");

    const stderr = await withGetuidAfter(2, () => writeOne("query owner second"));

    expectRefusal(stderr, paths.queryPath, "the trace file must be owned by the process user");
    expect(readFileSync(paths.queryPath, "utf8")).toBe(before);
  });

  for (const [label, mode] of [["group", 0o640], ["other", 0o604]] as const) {
    test(`T2 a query output with ${label} permission bits is refused on the next flush`, async () => {
      enable();
      const dir = seedDir();
      seedKey(dir);
      const first = traceSession(`query ${label} first`)!;
      first.record({ returned: ["one"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      const paths = _searchTracePathsForTests();
      const before = readFileSync(paths.queryPath, "utf8");
      chmodSync(paths.queryPath, mode);

      const stderr = await writeOne(`query ${label} second`);
      expectRefusal(stderr, paths.queryPath, "the trace file must not grant group or other access");
      expect(readFileSync(paths.queryPath, "utf8")).toBe(before);
    });
  }

  test("T3 a pre-existing sentinel at the line path is refused and kept, with no query counterpart", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const paths = _searchTracePathsForTests();
    writeFileSync(paths.linePath, "sentinel-line-bytes", { mode: 0o600 });
    chmodSync(paths.linePath, 0o600);

    const stderr = await writeOne("sentinel line query");

    expectRefusal(stderr, paths.linePath, "an output file already exists at this worker's path");
    expect(readFileSync(paths.linePath, "utf8")).toBe("sentinel-line-bytes");
    expect(existsSync(paths.queryPath)).toBe(false);
  });

  test("T3 a pre-existing sentinel at the query path leaves no newly created line counterpart", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const paths = _searchTracePathsForTests();
    writeFileSync(paths.queryPath, "sentinel-query-bytes", { mode: 0o600 });
    chmodSync(paths.queryPath, 0o600);

    const stderr = await writeOne("sentinel query query");

    expectRefusal(stderr, paths.queryPath, "an output file already exists at this worker's path");
    expect(readFileSync(paths.queryPath, "utf8")).toBe("sentinel-query-bytes");
    expect(existsSync(paths.linePath)).toBe(false);
  });

  test("T4 a line output that exists before the first write is refused; the created key remains", async () => {
    enable();
    const dir = seedDir();
    const paths = _searchTracePathsForTests();
    writeFileSync(paths.linePath, "early-line", { mode: 0o600 });
    chmodSync(paths.linePath, 0o600);

    const stderr = await writeOne("state a query");

    expectRefusal(stderr, paths.linePath, "an output file already exists at this worker's path");
    expect(readFileSync(paths.linePath, "utf8")).toBe("early-line");
    expect(existsSync(paths.queryPath)).toBe(false);
    // The key written before the refusal remains.
    expect(readFileSync(join(dir, SEARCH_TRACE_KEY_FILE)).length).toBe(32);
  });

  test("T4 a pre-existing query output with queued drops keeps the drop marker and the sentinel", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const paths = _searchTracePathsForTests();
    writeFileSync(paths.queryPath, "state-b-query", { mode: 0o600 });
    chmodSync(paths.queryPath, 0o600);

    const session = traceSession("state b query")!;
    for (let i = 0; i < SEARCH_TRACE_BUFFER_MAX + 1; i++) {
      session.record({ returned: [], abstained: false, guarded: false });
    }
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, paths.queryPath, "an output file already exists at this worker's path");
    expect(readFileSync(paths.queryPath, "utf8")).toBe("state-b-query");
    const lines = parseLines(paths.linePath);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("dropped");
  });

  test("T4 a line left by an earlier flush whose mode then fails is not paired with a new query file", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const session = traceSession("state c first")!;
    for (let i = 0; i < SEARCH_TRACE_BUFFER_MAX + 1; i++) {
      session.record({ returned: [], abstained: false, guarded: false });
    }
    // The first flush writes the drop marker's line, then the switch goes away
    // before the query output is opened.
    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      const written = writeSync(fd, buffer as Uint8Array, offset, length);
      calls += 1;
      if (calls === 1) rmSync(join(root, SEARCH_TRACE_MARKER));
      return written;
    });
    await _searchTraceFlushForTests();
    _setSearchTraceWriteForTests(null);
    const paths = _searchTracePathsForTests();
    expect(existsSync(paths.linePath)).toBe(true);
    expect(existsSync(paths.queryPath)).toBe(false);

    // Restore the switch and let the line's mode fail.
    marker();
    chmodSync(paths.linePath, 0o644);

    const stderr = await collectStderr(() => {
      session.record({ returned: ["on"], abstained: false, guarded: false });
      return _searchTraceFlushForTests();
    });

    expectRefusal(stderr, paths.linePath, "the trace file must not grant group or other access");
    expect(existsSync(paths.queryPath)).toBe(false);
  });

  test("U1 a line output replaced by a symbolic link during a failed append is refused", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("u1a first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const target = join(root, "u1a-target");
    writeFileSync(target, "target-before\n", { mode: 0o600 });

    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 1) {
        rmSync(paths.linePath);
        symlinkSync(target, paths.linePath);
        return 0; // a short write enters failWrite
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const second = traceSession("u1a second")!;
    second.record({ returned: ["two"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, paths.linePath, "the output file must not be a symbolic link");
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("target-before\n");
  });

  test("U1 a line output deleted during a failed append is refused, not re-created", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("u1b first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();

    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 1) {
        rmSync(paths.linePath);
        return 0; // a short write enters failWrite
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const second = traceSession("u1b second")!;
    second.record({ returned: ["two"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, paths.linePath, "the output file is missing and is not re-created");
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(existsSync(paths.linePath)).toBe(false);
  });

  test("U1 a trace directory replaced by a symbolic link during a failed append is refused", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("u1c first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const stored = join(root, "u1c-stored");
    mkdirSync(stored, { mode: 0o700 });
    chmodSync(stored, 0o700);

    let calls = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 1) {
        renameSync(dir, join(root, "u1c-moved"));
        symlinkSync(stored, dir, "dir");
        return 0; // a short write enters failWrite
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const second = traceSession("u1c second")!;
    second.record({ returned: ["two"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, dir, "the trace directory must be a real directory");
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(listOrNull(stored)).toEqual([]);
    expect(lsLink(dir)).toBe(true);
  });

  test("U3 a query output created on the first flush then rejected is refused and both new outputs are unlinked", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const session = traceSession("u3 query owner")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const paths = _searchTracePathsForTests();
    // The directory, the key and the line output pass; the query check sees a
    // foreign owner.
    const stderr = await withGetuidAfter(3, () => collectStderr(() => _searchTraceFlushForTests()));

    expectRefusal(stderr, paths.queryPath, "the trace file must be owned by the process user");
    expect(existsSync(paths.linePath)).toBe(false);
    expect(existsSync(paths.queryPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
  });

  test("U3 a close error during cleanup keeps the query-owner refusal and stops later opens", async () => {
    // One short line: both closes and both cleanup unlinks fail after the refusal.
    enable();
    const dir = seedDir();
    seedKey(dir);
    const session = traceSession("u3 close owner")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const paths = _searchTracePathsForTests();
    const keyPath = join(dir, SEARCH_TRACE_KEY_FILE);
    const opens: string[] = [];
    const openedFds = new Map<number, string>();
    const closes: (string | undefined)[] = [];
    const unlinks: string[] = [];
    let stderr: string[];
    let opensAtRefusal: string[];
    let laterStderr: string[];
    try {
      _setSearchTraceFsForTests({
        open: (path, flags, mode) => {
          opens.push(path);
          const fd = openSync(path, flags, mode);
          openedFds.set(fd, path);
          return fd;
        },
        close: (fd) => {
          closes.push(openedFds.get(fd));
          closeSync(fd);
          throw Object.assign(new Error("injected close failure"), { code: "EIO" });
        },
        unlink: (path) => {
          unlinks.push(path);
          throw Object.assign(new Error("injected unlink failure"), { code: "EACCES" });
        },
      });
      stderr = await withGetuidAfter(3, () => collectStderr(() => _searchTraceFlushForTests()));
      opensAtRefusal = [...opens];
      const later = traceSession("u3 close owner later")!;
      later.record({ returned: ["y"], abstained: false, guarded: false });
      laterStderr = await collectStderr(() => _searchTraceFlushForTests());
    } finally {
      _setSearchTraceFsForTests(null);
    }

    expectRefusal(stderr, paths.queryPath, "the trace file must be owned by the process user");
    expect(_searchTraceStatsForTests().errors).toBe(0);
    expect(opensAtRefusal).toEqual([keyPath, paths.linePath, paths.queryPath]);
    expect(opens).toEqual([keyPath, paths.linePath, paths.queryPath]);
    // Cleanup went through the injected close and unlink for both outputs.
    expect(closes).toEqual([paths.linePath, paths.queryPath]);
    expect(unlinks).toEqual([paths.linePath, paths.queryPath]);
    expect(laterStderr).toEqual([]);
  });

  for (const mode of [0o704, 0o701] as const) {
    test(`U5 a search-trace directory with mode ${mode.toString(8)} is refused`, async () => {
      enable();
      const dir = seedDir();
      seedKey(dir);
      chmodSync(dir, mode);

      const stderr = await writeOne(`u5 mode ${mode.toString(8)} query`);

      expectRefusal(stderr, dir, "the trace directory must not grant group or other access");
      expect(_searchTraceStatsForTests().refused).toBe(true);
      expect(_searchTraceStatsForTests().stopped).toBe(true);
      expect(readdirSync(dir)).toEqual([SEARCH_TRACE_KEY_FILE]);
    });
  }

  test("T4 rejects single-bit deviations from 0700 on the directory and 0600 on an opened key descriptor", async () => {
    // One short line: each row moves one permission or special bit off the exact mode.
    const rows: { target: "dir" | "key"; mode: number }[] = [];
    for (const [target, baseMode] of [["dir", 0o700], ["key", 0o600]] as const) {
      for (let bit = 0; bit < 12; bit += 1) rows.push({ target, mode: baseMode ^ (1 << bit) });
    }
    expect(rows).toHaveLength(24);

    for (const row of rows) {
      const rowRoot = join(root, `t4-${row.target}-${row.mode.toString(8)}`);
      mkdirSync(rowRoot, { mode: 0o700 });
      process.env.ROOTPATH = rowRoot;
      process.env.FLAIR_SEARCH_TRACE = "1";
      delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
      _resetSearchTraceForTests();
      writeFileSync(join(rowRoot, SEARCH_TRACE_MARKER), "");
      const dir = join(rowRoot, SEARCH_TRACE_DIR);
      mkdirSync(dir, { mode: 0o700 });
      seedKey(dir);
      const keyPath = join(dir, SEARCH_TRACE_KEY_FILE);

      const target = row.target === "dir" ? dir : keyPath;
      const noun = row.target === "dir" ? "the trace directory" : "the trace file";
      const exact = row.target === "dir" ? "0700" : "0600";
      const rule =
        (row.mode & 0o077) !== 0
          ? `${noun} must not grant group or other access`
          : `${noun} must have mode ${exact}`;
      let fakedKeyStats = 0;
      let stderr: string[];
      try {
        if (row.target === "dir") {
          // The host sets every directory row; the check reads the real mode.
          chmodSync(dir, row.mode);
          expect(lstatSync(dir).mode & 0o7777).toBe(row.mode);
        } else {
          // The key stays 0600 so the open succeeds; only its descriptor stat moves.
          const keyFds = new Set<number>();
          _setSearchTraceFsForTests({
            open: (path, flags, mode) => {
              const fd = openSync(path, flags, mode);
              if (path === keyPath) keyFds.add(fd);
              return fd;
            },
            fstat: (fd) => {
              const st = fstatSync(fd);
              if (!keyFds.delete(fd)) return st;
              fakedKeyStats += 1;
              const mode = (st.mode & ~0o7777) | row.mode;
              return { isFile: () => true, uid: st.uid, mode, nlink: 1, size: st.size } as unknown as typeof st;
            },
          });
        }
        stderr = await writeOne(`t4 ${row.target} ${row.mode.toString(8)} query`);
      } finally {
        _setSearchTraceFsForTests(null);
        if (row.target === "dir") chmodSync(dir, 0o700);
      }

      expectRefusal(stderr, target, rule);
      if (row.target === "key") {
        expect(fakedKeyStats).toBe(1);
        expect(lstatSync(keyPath).mode & 0o7777).toBe(0o600);
      }
    }
  });

  test("T3 a multiply linked line output is refused on the cap path and on the fallback probe", async () => {
    type Paths = { linePath: string; queryPath: string };
    const rows = [
      {
        label: "cap decision",
        expectedOpens: (paths: Paths) => [paths.linePath],
        prepare: (paths: { linePath: string; queryPath: string }, link: () => void) => {
          const current = readFileSync(paths.linePath, "utf8");
          process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = String(nonMarkerBytes(current) + 10);
          link();
        },
      },
      {
        label: "fallback size probe",
        expectedOpens: (paths: Paths) => [paths.linePath, paths.queryPath, paths.linePath],
        prepare: (paths: { linePath: string; queryPath: string }, link: () => void) => {
          const size = lstatSync(paths.linePath).size;
          truncateSync(paths.linePath, size - 10);
          _setSearchTraceWriteForTests(() => {
            link();
            return 0;
          });
        },
      },
    ];

    for (const [index, row] of rows.entries()) {
      const rowRoot = join(root, `t3-${index}`);
      mkdirSync(rowRoot, { mode: 0o700 });
      process.env.ROOTPATH = rowRoot;
      process.env.FLAIR_SEARCH_TRACE = "1";
      delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
      _resetSearchTraceForTests();
      writeFileSync(join(rowRoot, SEARCH_TRACE_MARKER), "");
      const dir = join(rowRoot, SEARCH_TRACE_DIR);
      mkdirSync(dir, { mode: 0o700 });
      seedKey(dir);

      const first = traceSession(`t3 ${row.label} first`)!;
      first.record({ returned: ["one"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      const paths = _searchTracePathsForTests();

      const link = () => linkSync(paths.linePath, join(rowRoot, "extra-link"));
      const opens: string[] = [];
      let lineBefore: Buffer;
      let queryBefore: Buffer;
      let stderr: string[];
      let opensAtRefusal: string[];
      let laterStderr: string[];
      try {
        row.prepare(paths, link);
        lineBefore = readFileSync(paths.linePath);
        queryBefore = readFileSync(paths.queryPath);
        _setSearchTraceFsForTests({
          open: (path, flags, mode) => {
            opens.push(path);
            return openSync(path, flags, mode);
          },
        });
        const second = traceSession(`t3 ${row.label} second`)!;
        second.record({ returned: ["two"], abstained: false, guarded: false });
        stderr = await collectStderr(() => _searchTraceFlushForTests());
        opensAtRefusal = [...opens];
        const later = traceSession(`t3 ${row.label} later`)!;
        later.record({ returned: ["three"], abstained: false, guarded: false });
        laterStderr = await collectStderr(() => _searchTraceFlushForTests());
      } finally {
        _setSearchTraceFsForTests(null);
        _setSearchTraceWriteForTests(null);
      }

      expectRefusal(stderr, paths.linePath, "the trace file must have exactly one link");
      expect(opensAtRefusal).toEqual(row.expectedOpens(paths));
      expect(opens).toEqual(row.expectedOpens(paths));
      expect(laterStderr).toEqual([]);
      expect(readFileSync(paths.linePath).equals(lineBefore)).toBe(true);
      expect(readFileSync(paths.queryPath).equals(queryBefore)).toBe(true);
    }
  });

  test("T5 every writer open carries O_NOFOLLOW", async () => {
    // One short line: the spy records create, append, probe and key-read opens.
    const opens: number[] = [];
    const spy = {
      open: (path: string, flags: number, mode?: number) => {
        opens.push(flags);
        return openSync(path, flags, mode);
      },
    };
    enable();
    seedDir();
    _setSearchTraceFsForTests(spy);
    await writeOne("t5 create query");
    await writeOne("t5 append query");
    _setSearchTraceWriteForTests(() => 0);
    await writeOne("t5 probe query");
    _setSearchTraceWriteForTests(null);

    const rowRoot = join(root, "t5-key-read");
    mkdirSync(rowRoot, { mode: 0o700 });
    process.env.ROOTPATH = rowRoot;
    delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
    _resetSearchTraceForTests();
    _setSearchTraceFsForTests(spy);
    writeFileSync(join(rowRoot, SEARCH_TRACE_MARKER), "");
    const keyDir = join(rowRoot, SEARCH_TRACE_DIR);
    mkdirSync(keyDir, { mode: 0o700 });
    seedKey(keyDir);
    await writeOne("t5 key read query");
    _setSearchTraceFsForTests(null);

    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const accessModeMask = 0o3;
    expect(opens.length).toBeGreaterThanOrEqual(6);
    expect(opens.filter((flags) => (flags & noFollow) !== noFollow)).toEqual([]);
    expect(opens.some((flags) => (flags & fsConstants.O_CREAT) !== 0)).toBe(true);
    expect(opens.some((flags) => (flags & fsConstants.O_APPEND) !== 0)).toBe(true);
    expect(opens.some((flags) => (flags & accessModeMask) === fsConstants.O_RDONLY)).toBe(true);
  });

  test("T5 a path containing a carriage return and a newline yields one escaped diagnostic line", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    const nested = join(root, "data\r\nline");
    mkdirSync(nested, { mode: 0o700 });
    chmodSync(nested, 0o700);
    writeFileSync(join(nested, SEARCH_TRACE_MARKER), "");
    writeFileSync(join(nested, SEARCH_TRACE_DIR), "not a directory");
    process.env.ROOTPATH = nested;

    const session = traceSession("newline path query")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const text = await collectStderrText(() => _searchTraceFlushForTests());

    const escaped = join(nested, SEARCH_TRACE_DIR).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
    expect(escaped).toContain("\\r\\n");
    expect(text).toBe(
      `search-trace: refusing to trace ${escaped}: the trace directory must be a real directory\n`,
    );
    expect(text.split("\n")).toHaveLength(2);
    expect(text).not.toContain("\r");
    expect(text).not.toContain("newline path query");
  });

  test("T5 the diagnostic carries no query text and no key bytes", async () => {
    enable();
    const dir = seedDir();
    const keyBytes = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
    seedKey(dir, keyBytes, 0o640);
    const query = "diagnostic-query-token-3405";

    const session = traceSession(query)!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const text = await collectStderrText(() => _searchTraceFlushForTests());

    expect(text).toBe(
      `search-trace: refusing to trace ${join(dir, SEARCH_TRACE_KEY_FILE)}: ` +
        "the trace file must not grant group or other access\n",
    );
    expect(text).not.toContain(query);
    expect(text).not.toContain(keyBytes.toString("hex"));
    expect(text).not.toContain(keyBytes.toString("base64"));
  });

  test("T5 a refusal met during the fallback is reported as a refusal", async () => {
    enable();
    const target = join(root, "switch-target");
    writeFileSync(target, "", { mode: 0o600 });
    let first = true;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (first) {
        first = false;
        rmSync(join(root, SEARCH_TRACE_MARKER));
        symlinkSync(target, join(root, SEARCH_TRACE_MARKER));
        return 0; // a short key write: an I/O failure enters failWrite
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("fallback refusal")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, join(root, SEARCH_TRACE_MARKER), "the switch file must be a regular file");
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  test("T7 a cap refusal during a marker append stops the worker and keeps the target bytes", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    const target = join(root, "query-target");
    writeFileSync(target, "query-target-bytes", { mode: 0o600 });
    const paths = _searchTracePathsForTests();
    let swapped = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      const n = writeSync(fd, buffer as Uint8Array, offset, length);
      const text = Buffer.from(buffer as Uint8Array).toString();
      if (!swapped && text.includes("\"text\"") && !text.includes("byte-cap-reached")) {
        swapped = true;
        rmSync(paths.queryPath);
        symlinkSync(target, paths.queryPath);
      }
      return n;
    });

    const session = traceSession("cap refusal query")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`r-${i}`], abstained: false, guarded: false });
    }
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(swapped).toBe(true);
    expectRefusal(stderr, paths.queryPath, "the output file must not be a symbolic link");
    expect(readFileSync(target, "utf8")).toBe("query-target-bytes");
    const lines = parseLines(paths.linePath);
    expect(lines[lines.length - 1].kind).toBe("cap");
    expect(_searchTraceStatsForTests().refused).toBe(true);
  });

  test("T7 a failed first cap marker still lets the second marker land", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    let failed = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      const text = Buffer.from(buffer as Uint8Array).toString();
      if (!failed && text.includes("byte-cap-reached")) {
        failed = true;
        return 0;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("cap first marker failure")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`c-${i}`], abstained: false, guarded: false });
    }
    await _searchTraceFlushForTests();

    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    const queries = parseLines(paths.queryPath);
    expect(lines.some((l) => l.kind === "cap")).toBe(false);
    expect(queries[queries.length - 1].kind).toBe("cap");
    expect(_searchTraceStatsForTests().errors).toBe(1);
    expect(_searchTraceStatsForTests().refused).toBe(false);
  });

  test("T7 a failed second cap marker leaves the first marker in place", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    let capWrites = 0;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      const text = Buffer.from(buffer as Uint8Array).toString();
      if (text.includes("byte-cap-reached")) {
        capWrites += 1;
        if (capWrites === 2) return 0;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("cap second marker failure")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`c-${i}`], abstained: false, guarded: false });
    }
    await _searchTraceFlushForTests();

    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    const queries = parseLines(paths.queryPath);
    expect(lines[lines.length - 1].kind).toBe("cap");
    expect(queries.some((l) => l.kind === "cap")).toBe(false);
    expect(_searchTraceStatsForTests().errors).toBe(1);
  });

  test("T8 a directory at the switch is refused", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    mkdirSync(join(root, SEARCH_TRACE_MARKER));

    const session = traceSession("directory switch query")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, join(root, SEARCH_TRACE_MARKER), "the switch file must be a regular file");
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
  });

  test("T8 a switch replaced by a link between two entries stops the second entry", async () => {
    enable();
    const target = join(root, "switch-target");
    writeFileSync(target, "", { mode: 0o600 });
    let swapped = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      const n = writeSync(fd, buffer as Uint8Array, offset, length);
      const text = Buffer.from(buffer as Uint8Array).toString();
      if (!swapped && text.includes("\"text\"")) {
        swapped = true;
        rmSync(join(root, SEARCH_TRACE_MARKER));
        symlinkSync(target, join(root, SEARCH_TRACE_MARKER));
      }
      return n;
    });

    const session = traceSession("switch mid flush")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    session.record({ returned: ["second"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    const paths = _searchTracePathsForTests();
    expect(parseLines(paths.linePath)).toHaveLength(1);
    expect(parseLines(paths.queryPath)).toHaveLength(1);
    expectRefusal(stderr, join(root, SEARCH_TRACE_MARKER), "the switch file must be a regular file");
  });

  test("T9 a directory that appears before the mkdir lets the worker write normally", async () => {
    enable();
    _setSearchTraceMkdirForTests((path) => {
      // A second worker creates the directory first; this worker's mkdir meets EEXIST.
      mkdirSync(path, { mode: 0o700 });
      mkdirSync(path, { mode: 0o700 });
    });

    const session = traceSession("race directory")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
    const stats = _searchTraceStatsForTests();
    expect(stats.refused).toBe(false);
    expect(stats.errors).toBe(0);
    const lines = parseLines(_searchTracePathsForTests().linePath);
    expect(lines).toHaveLength(1);
    expect(lines[0].returned).toEqual(["first"]);
  });

  test("T9 a link that appears before the mkdir is refused and its target is untouched", async () => {
    enable();
    const target = join(root, "race-target");
    mkdirSync(target, { mode: 0o700 });
    chmodSync(target, 0o700);
    _setSearchTraceMkdirForTests((path) => {
      // Another worker's directory is a link; this worker's mkdir meets EEXIST.
      symlinkSync(target, path, "dir");
      mkdirSync(path, { mode: 0o700 });
    });

    const session = traceSession("race link")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, join(root, SEARCH_TRACE_DIR), "the trace directory must be a real directory");
    expect(readdirSync(target)).toEqual([]);
    expect(_searchTraceStatsForTests().refused).toBe(true);
  });

  test("C1 a fallback that reads a directory at the line path is a refusal, not a silent return", async () => {
    enable();
    const dir = seedDir();
    seedKey(dir);
    const first = traceSession("c1 first")!;
    first.record({ returned: ["one"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    let failed = false;
    _setSearchTraceWriteForTests((fd, buffer, offset, length) => {
      if (!failed) {
        failed = true;
        // Enter failWrite with a directory where the created line file was.
        rmSync(paths.linePath);
        mkdirSync(paths.linePath, { mode: 0o700 });
        return 0;
      }
      return writeSync(fd, buffer as Uint8Array, offset, length);
    });

    const session = traceSession("c1 second")!;
    session.record({ returned: ["two"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, paths.linePath, "the trace file must be a regular file");
    expect(_searchTraceStatsForTests().refused).toBe(true);
  });

  test("C5 flush refuses missing capabilities before rechecking the switch", async () => {
    const realGetuid = process.getuid;
    const rows: { label: string; apply: () => void; undo: () => void }[] = [
      {
        label: "getuid missing",
        apply: () => {
          process.getuid = undefined as unknown as typeof process.getuid;
        },
        undo: () => {
          process.getuid = realGetuid;
        },
      },
      {
        label: "O_NOFOLLOW absent",
        apply: () => _setSearchTraceNoFollowForTests(undefined),
        undo: () => _setSearchTraceNoFollowForTests(null),
      },
      {
        label: "O_NOFOLLOW 0",
        apply: () => _setSearchTraceNoFollowForTests(0),
        undo: () => _setSearchTraceNoFollowForTests(null),
      },
    ];

    for (const row of rows) {
      enable();
      const dir = join(root, SEARCH_TRACE_DIR);
      expect(existsSync(dir)).toBe(false);
      const session = traceSession(`platform checks ${row.label}`)!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      const opens: string[] = [];
      let mkdirs = 0;
      let switchLookups = 0;
      let stderr: string[];
      try {
        _setSearchTraceMkdirForTests((path) => {
          mkdirs += 1;
          mkdirSync(path, { mode: 0o700 });
        });
        _setSearchTraceFsForTests({
          open: (path, flags, mode) => {
            opens.push(path);
            return openSync(path, flags, mode);
          },
          lstatSwitch: (path) => {
            switchLookups += 1;
            if (switchLookups === 1) {
              throw Object.assign(new Error("transient switch lstat failure"), { code: "EACCES" });
            }
            return lstatSync(path);
          },
        });
        row.apply();
        stderr = await collectStderr(() => _searchTraceFlushForTests());
      } finally {
        row.undo();
        _setSearchTraceFsForTests(null);
        _setSearchTraceMkdirForTests(null);
      }

      expectRefusal(stderr, dir, "link and owner checks unavailable on this platform");
      expect(_searchTraceStatsForTests().refused).toBe(true);
      expect(switchLookups).toBe(0);
      expect(mkdirs).toBe(0);
      expect(opens).toEqual([]);
      expect(existsSync(dir)).toBe(false);
    }
  });
});

describe("flair#3405 — the switch window", () => {
  const HOUR = 60 * 60 * 1000;

  function enableAt(hours?: string): void {
    process.env.FLAIR_SEARCH_TRACE = "1";
    if (hours !== undefined) process.env[SEARCH_TRACE_WINDOW_HOURS_ENV] = hours;
    _resetSearchTraceForTests();
    marker();
  }

  function setSwitchTime(ms: number): void {
    const when = new Date(ms);
    utimesSync(join(root, SEARCH_TRACE_MARKER), when, when);
  }

  function switchStat() {
    return lstatSync(join(root, SEARCH_TRACE_MARKER));
  }

  test("T1 an expired switch writes nothing, keeps the worker running and leaves the switch alone; touching it re-opens the window", async () => {
    enableAt("168");
    const session = traceSession("expired window query")!;
    // The session existed while the window was open; the window then closes.
    setSwitchTime(Date.now() - 8 * 24 * HOUR);
    const before = switchStat();
    session.record({ returned: ["expired"], abstained: false, guarded: false });
    // The switch was already outside its window at record(), so nothing queued.
    expect(_searchTraceStatsForTests().pending).toBe(0);
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
    const stats = _searchTraceStatsForTests();
    expect(stats.stopped).toBe(false);
    expect(stats.refused).toBe(false);
    expect(stats.pending).toBe(0);
    // The writer never modifies or removes the switch.
    expect(switchStat().mtimeMs).toBe(before.mtimeMs);

    // Touching the switch re-opens the window for the same running worker.
    setSwitchTime(Date.now());
    session.record({ returned: ["reopened"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath).filter((l) => l.kind === undefined);
    expect(lines.length).toBe(1);
    expect(lines[0].returned).toEqual(["reopened"]);
    expect(_searchTraceStatsForTests().stopped).toBe(false);
  });

  test("T1 entries queued while the switch is live are not written when it expires before the flush", async () => {
    enableAt("1");
    const session = traceSession("queued then expired query")!;
    session.record({ returned: ["queued"], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().pending).toBe(1);
    // The window closes after the record and before the deferred flush runs.
    setSwitchTime(Date.now() - 2 * HOUR);
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(_searchTraceStatsForTests().stopped).toBe(false);
  });

  test("T1 a switch one hour in the future writes nothing", async () => {
    enableAt();
    const session = traceSession("future window query")!;
    setSwitchTime(Date.now() + HOUR);
    session.record({ returned: ["future"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
    expect(_searchTraceStatsForTests().stopped).toBe(false);
    expect(_searchTraceStatsForTests().pending).toBe(0);
  });

  test("T1 a non-positive or non-numeric window value means the default", async () => {
    for (const value of ["0", "-4", "soon"]) {
      delMarkerFiles();
      enableAt(value);
      const session = traceSession(`default window ${value}`)!;
      setSwitchTime(Date.now() - 8 * 24 * HOUR);
      session.record({ returned: ["default"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();
    }
    // The same switch age under a wider window admits a record.
    delMarkerFiles();
    enableAt("400");
    const session = traceSession("wide window query")!;
    setSwitchTime(Date.now() - 8 * 24 * HOUR);
    session.record({ returned: ["wide"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    expect(parseLines(_searchTracePathsForTests().linePath).length).toBe(1);
  });

  /** Reset the writer and remove this iteration's trace files. */
  function delMarkerFiles(): void {
    _resetSearchTraceForTests();
    rmSync(join(root, SEARCH_TRACE_DIR), { recursive: true, force: true });
    rmSync(join(root, SEARCH_TRACE_MARKER), { force: true });
  }
});

describe("flair#3405 — the total threshold", () => {
  function setup(): string {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  function seedFile(dir: string, name: string, bytes: number): void {
    writeFileSync(join(dir, name), Buffer.alloc(bytes, "s"), { mode: 0o600 });
  }

  async function writeOne(q: string): Promise<string[]> {
    const session = traceSession(q)!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    return collectStderr(() => _searchTraceFlushForTests());
  }

  test("T2 a total at or over the threshold refuses a worker awaiting admission with one line, no key, no output and no marker", async () => {
    const dir = setup();
    seedFile(dir, "other-worker.jsonl", 200);
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "200";
    const session = traceSession("total threshold query")!;
    session.record({ returned: ["a"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, dir, "the trace total byte threshold is reached");
    expect(stderr.join("\n")).not.toContain("total threshold query");
    expect(readdirSync(dir)).toEqual(["other-worker.jsonl"]);
    const stats = _searchTraceStatsForTests();
    expect(stats.refused).toBe(true);
    expect(stats.stopped).toBe(true);

    // Latched: a later record in this worker writes nothing at all.
    session.record({ returned: ["b"], abstained: false, guarded: false });
    const later = await collectStderr(() => _searchTraceFlushForTests());
    expect(later).toEqual([]);
    expect(readdirSync(dir)).toEqual(["other-worker.jsonl"]);

    // Removing the seeded peer puts the directory below the threshold; a fresh
    // search on the same worker still writes nothing.
    rmSync(join(dir, "other-worker.jsonl"));
    const retried = traceSession("after peer removed query")!;
    retried.record({ returned: ["c"], abstained: false, guarded: false });
    const again = await collectStderr(() => _searchTraceFlushForTests());
    expect(again).toEqual([]);
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    expect(_searchTraceStatsForTests().stopped).toBe(true);

    // A fresh worker qualifies.
    _resetSearchTraceForTests();
    const fresh = await writeOne("fresh worker query");
    expect(fresh).toEqual([]);
    expect(readdirSync(dir)).toContain(SEARCH_TRACE_KEY_FILE);
  });

  test("T2 under the threshold a worker awaiting admission writes as today", async () => {
    const dir = setup();
    seedFile(dir, "other-worker.jsonl", 100);
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "1000";
    const stderr = await writeOne("under threshold query");

    expect(stderr).toEqual([]);
    expect(readdirSync(dir)).toContain(SEARCH_TRACE_KEY_FILE);
    expect(parseLines(_searchTracePathsForTests().linePath).length).toBe(1);
  });

  test("T2 a transient temp key counts toward the sum and is not refused as a file", async () => {
    const dir = setup();
    const tempName = `${SEARCH_TRACE_KEY_FILE}.${process.pid}.999999.tmp`;
    seedFile(dir, tempName, 120);
    seedFile(dir, "other-worker.jsonl", 100);
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "200";
    const stderr = await writeOne("temp key counted query");

    expectRefusal(stderr, dir, "the trace total byte threshold is reached");
    expect(readdirSync(dir).sort()).toEqual([tempName, "other-worker.jsonl"].sort());

    // The same file under a threshold that leaves room is accepted.
    _resetSearchTraceForTests();
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "1000";
    const accepted = await writeOne("temp key accepted query");
    expect(accepted).toEqual([]);
    expect(readdirSync(dir)).toContain(tempName);
  });

  test("T2 a non-regular child of the trace directory is refused", async () => {
    const dir = setup();
    writeFileSync(join(root, "outside.txt"), "outside\n");
    symlinkSync(join(root, "outside.txt"), join(dir, "linked.jsonl"));
    const stderr = await writeOne("symlink child query");

    expectRefusal(stderr, join(dir, "linked.jsonl"), "every entry in the trace directory must be a regular file");
    expect(_searchTraceStatsForTests().refused).toBe(true);

    rmSync(join(dir, "linked.jsonl"));
    mkdirSync(join(dir, "subdir"), { mode: 0o700 });
    _resetSearchTraceForTests();
    const second = await writeOne("subdir child query");
    expectRefusal(second, join(dir, "subdir"), "every entry in the trace directory must be a regular file");
  });

  test("T3 a worker admitted before another file crossed the threshold keeps writing up to its per-file cap", async () => {
    const dir = setup();
    const cap = 2000;
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = String(cap);
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "1000";
    const session = traceSession("open output query")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    expect(parseLines(paths.linePath).length).toBe(1);

    // Descriptors close after each pair. The threshold set before admission
    // stays in place; another worker's files push the directory over it and the
    // admitted worker keeps writing to its per-file cap.
    seedFile(dir, "other-worker.jsonl", 5000);

    let writes = 0;
    while (!_searchTraceStatsForTests().stopped && writes < 20) {
      session.record({ returned: [`more-${writes}`], abstained: false, guarded: false });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      expect(stderr).toEqual([]);
      writes += 1;
    }

    const lines = parseLines(paths.linePath);
    const real = lines.filter((l) => l.kind === undefined);
    expect(real.length).toBeGreaterThan(1);
    // It stopped at the per-file cap, with one marker line, not at the total.
    expect(_searchTraceStatsForTests().stopped).toBe(true);
    expect(lines.some((l) => l.kind === "cap")).toBe(true);
    expect(Buffer.byteLength(readOrNull(paths.linePath) ?? "")).toBeLessThan(cap + 200);
  });
});

describe("flair#3405 — admission and expiry", () => {
  const HOUR = 60 * 60 * 1000;

  function atThreshold(): string {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "other-worker.jsonl"), "seed\n", { mode: 0o600 });
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = String(Buffer.byteLength("seed\n"));
    return dir;
  }

  function snapshot(dir: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const name of readdirSync(dir)) {
      try {
        files.set(name, readFileSync(join(dir, name)).toString("base64"));
      } catch (err: any) {
        files.set(name, `unreadable:${err?.code}`);
      }
    }
    return files;
  }

  test("T1 a listing, child lstat or flush-start switch failure before admission stops the worker with one stderr line and no marker", async () => {
    const dir = atThreshold();
    const before = snapshot(dir);
    const cases: Array<[string, any]> = [
      ["listing", { readdir: () => { throw new Error("listing unavailable"); } }],
      ["child lstat", { lstatChild: () => { throw new Error("child lstat unavailable"); } }],
      ["switch", { lstatSwitch: () => { throw new Error("switch unavailable"); } }],
    ];
    for (const [name, hooks] of cases) {
      _resetSearchTraceForTests();
      const session = traceSession(`${name} failure query`)!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      _setSearchTraceFsForTests(hooks);
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      _setSearchTraceFsForTests(null);

      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain("could not be checked before admission");
      expect(stderr[0]).not.toContain("failure query");
      expect(snapshot(dir)).toEqual(before);
      const stats = _searchTraceStatsForTests();
      expect(stats.errors).toBe(1);
      expect(stats.stopped).toBe(true);
      expect(stats.refused).toBe(false);
    }
  });

  test("T1 an EACCES on the switch lookup creates no session at start and queues nothing at record", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const denied = () => {
      const err: any = new Error("switch unreadable");
      err.code = "EACCES";
      throw err;
    };

    // Before the call: the hook is installed before startSearchTrace runs.
    _setSearchTraceFsForTests({ lstatSwitch: denied });
    let created: ReturnType<typeof traceSession> = null;
    const started = await collectStderr(() => {
      created = traceSession("start eacces query");
    });
    _setSearchTraceFsForTests(null);
    expect(started).toEqual([]);
    expect(created).toBeNull();
    expect(listOrNull(dir)).toBeNull();

    // Before the call: a session that started while the switch was readable.
    _setSearchTraceFsForTests(null);
    const session = traceSession("record eacces query")!;
    _setSearchTraceFsForTests({ lstatSwitch: denied });
    const recorded = await collectStderr(() => session.record({ returned: ["x"], abstained: false, guarded: false }));
    _setSearchTraceFsForTests(null);
    expect(recorded).toEqual([]);
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(listOrNull(dir)).toBeNull();

    // With the lookup restored the same session records normally.
    session.record({ returned: ["after restore"], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().pending).toBe(1);
    await _searchTraceFlushForTests();
    const lines = parseLines(_searchTracePathsForTests().linePath).filter((l) => l.kind === undefined);
    expect(lines.map((l) => l.returned)).toEqual([["after restore"]]);
    expect(readdirSync(dir)).toContain(SEARCH_TRACE_KEY_FILE);
  });

  test("T1 a non-regular child at the key, line-output or query-output path refuses before creating anything", async () => {
    const dir = join(root, SEARCH_TRACE_DIR);
    for (const where of ["key", "line", "query"] as const) {
      rmSync(dir, { recursive: true, force: true });
      process.env.FLAIR_SEARCH_TRACE = "1";
      _resetSearchTraceForTests();
      marker();
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      const paths = _searchTracePathsForTests();
      const reserved = where === "key" ? join(dir, SEARCH_TRACE_KEY_FILE) : where === "line" ? paths.linePath : paths.queryPath;
      mkdirSync(reserved);
      const before = snapshot(dir);

      const session = traceSession(`${where} path directory query`)!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());

      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toBe(
        `search-trace: refusing to trace ${reserved}: every entry in the trace directory must be a regular file`,
      );
      expect(snapshot(dir)).toEqual(before);
      const stats = _searchTraceStatsForTests();
      expect(stats.refused).toBe(true);
      expect(stats.stopped).toBe(true);
      expect(stats.errors).toBe(0);
    }
  });

  test("T1 expiry during directory enumeration creates no key, and a later touch still writes", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const session = traceSession("expiry during scan query")!;
    session.record({ returned: ["scan"], abstained: false, guarded: false });

    const realNow = Date.now;
    let nowMs = realNow();
    Date.now = () => nowMs;
    try {
      _setSearchTraceFsForTests({
        readdir: (path) => {
          const names = readdirSync(path);
          // The switch expires during directory enumeration, before the
          // post-scan window check.
          nowMs += 200 * HOUR;
          return names;
        },
      });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      expect(stderr).toEqual([]);
    } finally {
      Date.now = realNow;
    }
    _setSearchTraceFsForTests(null);

    expect(readdirSync(dir)).toEqual([]);
    const stats = _searchTraceStatsForTests();
    expect(stats.stopped).toBe(false);
    expect(stats.refused).toBe(false);
    expect(stats.pending).toBe(0);

    setSwitchTime(realNow());
    session.record({ returned: ["after touch"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath).filter((l) => l.kind === undefined);
    expect(lines.map((l) => l.returned)).toEqual([["after touch"]]);
  });

  test("T5 an admission interrupted by expiry during enumeration is refused at the threshold on retry", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    const session = traceSession("retry admission query")!;
    session.record({ returned: ["scan"], abstained: false, guarded: false });

    const realNow = Date.now;
    let nowMs = realNow();
    Date.now = () => nowMs;
    try {
      _setSearchTraceFsForTests({
        readdir: (path) => {
          const names = readdirSync(path);
          nowMs += 200 * HOUR;
          return names;
        },
      });
      const first = await collectStderr(() => _searchTraceFlushForTests());
      expect(first).toEqual([]);
    } finally {
      Date.now = realNow;
    }
    _setSearchTraceFsForTests(null);
    expect(_searchTraceStatsForTests().pending).toBe(0);
    expect(_searchTraceStatsForTests().stopped).toBe(false);

    // Before the switch is touched again, a file at the threshold appears.
    writeFileSync(join(dir, "other-worker.jsonl"), Buffer.alloc(2000, "s"), { mode: 0o600 });
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "2000";
    setSwitchTime(realNow());
    const retried = traceSession("retry admission query")!;
    retried.record({ returned: ["retry"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expectRefusal(stderr, dir, "the trace total byte threshold is reached");
    expect(readdirSync(dir)).toEqual(["other-worker.jsonl"]);
    expect(_searchTraceStatsForTests().refused).toBe(true);
    expect(_searchTraceStatsForTests().stopped).toBe(true);
  });

  test("T1 expiry at the final cap check skips the second pair and cap markers; touching the switch and raising the cap lets the same worker write again", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);

    // Measure one entry with a roomy cap, then start over with a cap between one
    // and two entries so the second pair and the cap markers are skipped.
    const probe = traceSession("probe query")!;
    probe.record({ returned: ["probe"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const probeLine = readFileSync(_searchTracePathsForTests().linePath).length;
    _resetSearchTraceForTests();
    rmSync(dir, { recursive: true, force: true });
    marker();
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = String(Math.floor(probeLine * 1.5));

    const session = traceSession("cap expiry query")!;
    session.record({ returned: ["one"], abstained: false, guarded: false });
    session.record({ returned: ["two"], abstained: false, guarded: false });

    let switchCalls = 0;
    _setSearchTraceFsForTests({
      lstatSwitch: (path) => {
        switchCalls += 1;
        if (switchCalls >= 5) {
          const old = new Date(Date.now() - 200 * HOUR);
          utimesSync(path, old, old);
        }
        return lstatSync(path);
      },
    });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());
    _setSearchTraceFsForTests(null);

    expect(stderr).toEqual([]);
    const paths = _searchTracePathsForTests();
    const lines = parseLines(paths.linePath);
    expect(lines.filter((l) => l.kind === undefined).map((l) => l.returned)).toEqual([["one"]]);
    expect(lines.some((l) => l.kind === "cap")).toBe(false);
    expect(parseLines(paths.queryPath)).toHaveLength(1);
    const stopped = _searchTraceStatsForTests().stopped;
    expect(stopped).toBe(false);

    // This test touches the switch and raises the per-file cap; the same worker
    // writes again.
    setSwitchTime(Date.now());
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = String(probeLine * 10);
    session.record({ returned: ["three"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const after = parseLines(paths.linePath).filter((l) => l.kind === undefined);
    expect(after.map((l) => l.returned)).toEqual([["one"], ["three"]]);
    expect(parseLines(paths.queryPath)).toHaveLength(2);
  });

  test("T2 the documented defaults are window 168 h, total 2 GiB and per-file cap 64 MiB", () => {
    expect(SEARCH_TRACE_DEFAULT_WINDOW_HOURS).toBe(168);
    expect(SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(SEARCH_TRACE_DEFAULT_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  test("T2 the effective settings are numbers: absent, valid and each invalid value", () => {
    const HOUR_MS = 60 * 60 * 1000;
    const DEFAULT_WINDOW_MS = SEARCH_TRACE_DEFAULT_WINDOW_HOURS * HOUR_MS;
    type Case = { window?: string; perFile?: string; total?: string; windowMs: number; maxBytes: number; maxTotalBytes: number };
    const defaults = {
      windowMs: DEFAULT_WINDOW_MS,
      maxBytes: SEARCH_TRACE_DEFAULT_MAX_BYTES,
      maxTotalBytes: SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES,
    };
    const cases: Case[] = [
      { ...defaults },
      { window: "400", ...defaults, windowMs: 400 * HOUR_MS },
      { perFile: "2000", ...defaults, maxBytes: 2000 },
      { total: "1024", ...defaults, maxTotalBytes: 1024 },
    ];
    for (const value of [
      "1e308", "9007199254740993", "0.5", "0", "-1", "abc",
      " 1", "1 ", "1e0", "+1", "0x1", "4096.5", "1GiB", "1.0",
    ]) {
      cases.push({ window: value, ...defaults });
      cases.push({ perFile: value, ...defaults });
      cases.push({ total: value, ...defaults });
    }
    for (const c of cases) {
      delete process.env[SEARCH_TRACE_WINDOW_HOURS_ENV];
      delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
      delete process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV];
      if (c.window !== undefined) process.env[SEARCH_TRACE_WINDOW_HOURS_ENV] = c.window;
      if (c.perFile !== undefined) process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = c.perFile;
      if (c.total !== undefined) process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = c.total;
      expect(_searchTraceSettingsForTests()).toEqual({
        windowMs: c.windowMs,
        maxBytes: c.maxBytes,
        maxTotalBytes: c.maxTotalBytes,
      });
    }
  });

  test("T2 a fractional string that Number() rounds to 1 means the default, and 1 is still accepted", () => {
    const HOUR_MS = 60 * 60 * 1000;
    const defaults = {
      windowMs: SEARCH_TRACE_DEFAULT_WINDOW_HOURS * HOUR_MS,
      maxBytes: SEARCH_TRACE_DEFAULT_MAX_BYTES,
      maxTotalBytes: SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES,
    };
    const fractional = "0.99999999999999999";
    expect(Number(fractional)).toBe(1);
    const cases: Array<[string, string, typeof defaults]> = [
      [SEARCH_TRACE_WINDOW_HOURS_ENV, fractional, defaults],
      ["FLAIR_SEARCH_TRACE_MAX_BYTES", fractional, defaults],
      [SEARCH_TRACE_MAX_TOTAL_BYTES_ENV, fractional, defaults],
      [SEARCH_TRACE_WINDOW_HOURS_ENV, "1", { ...defaults, windowMs: HOUR_MS }],
      ["FLAIR_SEARCH_TRACE_MAX_BYTES", "1", { ...defaults, maxBytes: 1 }],
      [SEARCH_TRACE_MAX_TOTAL_BYTES_ENV, "1", { ...defaults, maxTotalBytes: 1 }],
    ];
    for (const [name, value, expected] of cases) {
      delete process.env[SEARCH_TRACE_WINDOW_HOURS_ENV];
      delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
      delete process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV];
      process.env[name] = value;
      expect({ name, value, settings: _searchTraceSettingsForTests() }).toEqual({ name, value, settings: expected });
    }
  });

  test("T2 invalid window, total and per-file values each behave as the default", async () => {
    const values = ["1e308", "9007199254740993", "0.5", "0", "-1", "abc"];
    const dir = join(root, SEARCH_TRACE_DIR);
    for (const value of values) {
      _resetSearchTraceForTests();
      rmSync(dir, { recursive: true, force: true });
      rmSync(join(root, SEARCH_TRACE_MARKER), { force: true });
      process.env.FLAIR_SEARCH_TRACE = "1";
      process.env[SEARCH_TRACE_WINDOW_HOURS_ENV] = value;
      marker();
      setSwitchTime(Date.now() - 8 * 24 * HOUR);
      expect(traceSession(`window default ${value}`)).toBeNull();
      expect(listOrNull(dir)).toBeNull();
    }
    for (const value of values) {
      _resetSearchTraceForTests();
      rmSync(dir, { recursive: true, force: true });
      delete process.env[SEARCH_TRACE_WINDOW_HOURS_ENV];
      process.env.FLAIR_SEARCH_TRACE = "1";
      process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = value;
      process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = value;
      marker();
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      writeFileSync(join(dir, "other-worker.jsonl"), Buffer.alloc(1024, "s"), { mode: 0o600 });
      const session = traceSession(`cap default ${value}`)!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      expect(stderr).toEqual([]);
      const lines = parseLines(_searchTracePathsForTests().linePath);
      expect(lines.filter((l) => l.kind === undefined)).toHaveLength(1);
      expect(lines.some((l) => l.kind === "cap")).toBe(false);
    }
  });

  test("T2 the literal environment variable names select the window and the total", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env["FLAIR_SEARCH_TRACE_WINDOW_HOURS"] = "1";
    _resetSearchTraceForTests();
    marker();
    setSwitchTime(Date.now() - 2 * HOUR);
    expect(traceSession("literal window query")).toBeNull();
    expect(listOrNull(join(root, SEARCH_TRACE_DIR))).toBeNull();

    delete process.env["FLAIR_SEARCH_TRACE_WINDOW_HOURS"];
    _resetSearchTraceForTests();
    rmSync(join(root, SEARCH_TRACE_MARKER), { force: true });
    process.env["FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES"] = "1";
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "other-worker.jsonl"), "seed\n", { mode: 0o600 });
    const session = traceSession("literal total query")!;
    session.record({ returned: ["x"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());
    expectRefusal(stderr, dir, "the trace total byte threshold is reached");
  });

  test("T3 the window is inclusive at 168 h and at the 5 minute future skew, and a write leaves the switch alone", async () => {
    const realNow = Date.now;
    const fixed = realNow();
    Date.now = () => fixed;
    try {
      process.env.FLAIR_SEARCH_TRACE = "1";
      process.env[SEARCH_TRACE_WINDOW_HOURS_ENV] = "168";
      _resetSearchTraceForTests();
      marker();
      const markerFile = join(root, SEARCH_TRACE_MARKER);
      const cases: Array<[string, number, boolean]> = [
        ["just inside 168 h", fixed - 168 * HOUR + 1000, true],
        ["exactly 168 h", fixed - 168 * HOUR, true],
        ["just past 168 h", fixed - 168 * HOUR - 1000, false],
        ["just under 5 min future", fixed + 5 * 60 * 1000 - 1000, true],
        ["exactly 5 min future", fixed + 5 * 60 * 1000, true],
        ["just over 5 min future", fixed + 5 * 60 * 1000 + 1000, false],
      ];
      for (const [name, mtime, open] of cases) {
        const when = new Date(mtime);
        utimesSync(markerFile, when, when);
        const session = traceSession(name);
        if (open) expect(session).not.toBeNull();
        else expect(session).toBeNull();
      }

      const when = new Date(fixed - HOUR);
      utimesSync(markerFile, when, when);
      const contents = readFileSync(markerFile);
      const before = lstatSync(markerFile);
      const live = traceSession("boundary write query")!;
      live.record({ returned: ["boundary"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();

      expect(readFileSync(markerFile)).toEqual(contents);
      expect(lstatSync(markerFile).mtimeMs).toBe(before.mtimeMs);
      const lines = parseLines(_searchTracePathsForTests().linePath).filter((l) => l.kind === undefined);
      expect(lines.map((l) => l.returned)).toEqual([["boundary"]]);
    } finally {
      Date.now = realNow;
    }
  });

  test("T4 the sum counts key bytes, query files and a regular non-JSONL file", async () => {
    const dir = join(root, SEARCH_TRACE_DIR);
    const peers = [SEARCH_TRACE_KEY_FILE, "peer.query.jsonl", "notes.txt"];
    for (const [threshold, admitted] of [[47, false], [48, true]] as const) {
      _resetSearchTraceForTests();
      rmSync(dir, { recursive: true, force: true });
      process.env.FLAIR_SEARCH_TRACE = "1";
      marker();
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      writeFileSync(join(dir, SEARCH_TRACE_KEY_FILE), Buffer.alloc(32, 7), { mode: 0o600 });
      writeFileSync(join(dir, "peer.query.jsonl"), Buffer.alloc(10, 7), { mode: 0o600 });
      writeFileSync(join(dir, "notes.txt"), Buffer.alloc(5, 7), { mode: 0o600 });
      process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = String(threshold);
      const session = traceSession("sum mix query")!;
      session.record({ returned: ["x"], abstained: false, guarded: false });
      const stderr = await collectStderr(() => _searchTraceFlushForTests());
      if (admitted) {
        expect(stderr).toEqual([]);
        const paths = _searchTracePathsForTests();
        expect(parseLines(paths.linePath).filter((l) => l.kind === undefined)).toHaveLength(1);
        expect(parseLines(paths.queryPath)).toHaveLength(1);
      } else {
        expectRefusal(stderr, dir, "the trace total byte threshold is reached");
        expect(readdirSync(dir).sort()).toEqual(peers.slice().sort());
      }
    }
  });

  test("T4 a worker establishes paired output with a transient temp key present", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.999999.tmp`), Buffer.alloc(120, 7), { mode: 0o600 });
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "1000";
    const session = traceSession("temp key pair query")!;
    session.record({ returned: ["pair"], abstained: false, guarded: false });
    const stderr = await collectStderr(() => _searchTraceFlushForTests());

    expect(stderr).toEqual([]);
    const paths = _searchTracePathsForTests();
    expect(parseLines(paths.linePath).filter((l) => l.kind === undefined)).toHaveLength(1);
    expect(parseLines(paths.queryPath)).toHaveLength(1);
  });

  test("T4 a threshold crossed after admission does not stop either output", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    const dir = join(root, SEARCH_TRACE_DIR);
    process.env[SEARCH_TRACE_MAX_TOTAL_BYTES_ENV] = "1000";
    const session = traceSession("crossed threshold query")!;
    session.record({ returned: ["first"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();
    const paths = _searchTracePathsForTests();

    // Another file arrives and the threshold is below the directory total.
    writeFileSync(join(dir, "other-worker.jsonl"), Buffer.alloc(5000, 7), { mode: 0o600 });
    session.record({ returned: ["second"], abstained: false, guarded: false });
    await _searchTraceFlushForTests();

    const lines = parseLines(paths.linePath).filter((l) => l.kind === undefined);
    expect(lines.map((l) => l.returned)).toEqual([["first"], ["second"]]);
    expect(parseLines(paths.queryPath)).toHaveLength(2);
  });

  function setSwitchTime(ms: number): void {
    const when = new Date(ms);
    utimesSync(join(root, SEARCH_TRACE_MARKER), when, when);
  }
});
