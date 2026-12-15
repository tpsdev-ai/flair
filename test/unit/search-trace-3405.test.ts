/**
 * flair#3405 slice 1 — the search trace writer's own contract.
 *
 * The writer is the piece that must never touch the search: `record()` is
 * synchronous, appends are asynchronous, the buffer is bounded, the file has a
 * byte cap, and a write error stops the worker without throwing. The real
 * Harper identity/path tests live in test/integration/search-trace-3405.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  _resetSearchTraceForTests,
  _searchTracePathsForTests,
  _searchTraceStatsForTests,
  SEARCH_TRACE_BUFFER_MAX,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_KEY_FILE,
  SEARCH_TRACE_MARKER,
  SEARCH_TRACE_QUERY_MAX_CHARS,
  startSearchTrace,
} from "../../resources/search-trace";

const KEY_WRITER = join(import.meta.dirname, "..", "helpers", "search-trace-key-writer-3405.ts");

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
  _resetSearchTraceForTests();
});

afterEach(() => {
  _resetSearchTraceForTests();
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
  delete process.env.FLAIR_SEARCH_TRACE_MAX_BYTES;
  rmSync(root, { recursive: true, force: true });
});

describe("flair#3405 — search trace availability", () => {
  test("unavailable (default): no session, no directory, no key", () => {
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
  test("writes one line with the documented fields and the query text only in the query file", async () => {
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

  test("a full buffer drops a line and records the drop count in the file", async () => {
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
    const lines = (readOrNull(paths.linePath) ?? "").trim().split("\n").map((l) => JSON.parse(l));
    const dropMarkers = lines.filter((l) => l.kind === "dropped");
    expect(dropMarkers.length).toBe(1);
    expect(dropMarkers[0].dropped).toBe(1);
  });

  test("the byte cap writes one final marker line and stops writing", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "400";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("cap query")!;
    for (let i = 0; i < 20; i++) {
      session.record({ returned: [`returned-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);
    const first = readOrNull(paths.linePath) ?? "";
    const lines = first.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[lines.length - 1].kind).toBe("cap");
    expect(lines[lines.length - 1].marker).toBe("byte-cap-reached");
    expect(_searchTraceStatsForTests().stopped).toBe(true);

    session.record({ returned: ["after-cap"], abstained: false, guarded: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(readOrNull(paths.linePath)).toBe(first);
  });

  test("a write error is counted and stops the worker without throwing", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();
    // A FILE where the trace directory should be makes every create fail.
    writeFileSync(join(root, SEARCH_TRACE_DIR), "not a directory");
    const session = traceSession("error query")!;
    expect(() => session.record({ returned: [], abstained: false, guarded: false })).not.toThrow();
    expect(await waitFor(() => _searchTraceStatsForTests().stopped)).toBe(true);
    // The failure is recorded once, not retried per search.
    const after = _searchTraceStatsForTests();
    session.record({ returned: [], abstained: false, guarded: false });
    expect(_searchTraceStatsForTests().errors).toBe(after.errors);
  });

  test("a line that would exceed the cap first writes the cap marker to both files", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "700";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("cap line query")!;
    for (let i = 0; i < 5; i++) {
      session.record({ returned: [`line-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\"cap\""))).toBe(true);

    const lineEntries = (readOrNull(paths.linePath) ?? "").trim().split("\n").map((l) => JSON.parse(l));
    const queryEntries = (readOrNull(paths.queryPath) ?? "").trim().split("\n").map((l) => JSON.parse(l));
    expect(lineEntries[lineEntries.length - 1].kind).toBe("cap");
    expect(queryEntries[queryEntries.length - 1].kind).toBe("cap");
    // The lines written before the marker match the query entries written
    // before it.
    const realLinesWritten = lineEntries.filter((l) => l.kind === undefined);
    const realQueriesWritten = queryEntries.filter((l) => l.kind === undefined);
    expect(realLinesWritten.length).toBe(realQueriesWritten.length);
    expect(realLinesWritten.map((l) => l.qh)).toEqual(realQueriesWritten.map((q) => q.qh));
  });

  test("a query entry that would exceed the cap first writes the cap marker to both files", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    process.env.FLAIR_SEARCH_TRACE_MAX_BYTES = "3000";
    _resetSearchTraceForTests();
    marker();
    const session = traceSession("q".repeat(2000))!;
    for (let i = 0; i < 3; i++) {
      session.record({ returned: [`query-${i}`], abstained: false, guarded: false });
    }
    const paths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(paths.queryPath) ?? "").includes("\"cap\""))).toBe(true);
    expect(await waitFor(() => (readOrNull(paths.linePath) ?? "").includes("\"cap\""))).toBe(true);

    const lineEntries = (readOrNull(paths.linePath) ?? "").trim().split("\n").map((l) => JSON.parse(l));
    const queryEntries = (readOrNull(paths.queryPath) ?? "").trim().split("\n").map((l) => JSON.parse(l));
    expect(queryEntries[queryEntries.length - 1].kind).toBe("cap");
    expect(lineEntries[lineEntries.length - 1].kind).toBe("cap");
    // No line was written without its query entry.
    expect(lineEntries.filter((l) => l.kind === undefined).length).toBe(
      queryEntries.filter((q) => q.kind === undefined).length,
    );
  });

  test("a query longer than the limit is stored truncated", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();

    const long = "L".repeat(SEARCH_TRACE_QUERY_MAX_CHARS + 1);
    const longSession = traceSession(long)!;
    longSession.record({ returned: [], abstained: false, guarded: false });
    const longPaths = _searchTracePathsForTests();
    expect(await waitFor(() => (readOrNull(longPaths.queryPath) ?? "").includes("\n"))).toBe(true);
    const longEntry = JSON.parse((readOrNull(longPaths.queryPath) ?? "").trim().split("\n")[0]!);
    expect(longEntry.text.length).toBe(SEARCH_TRACE_QUERY_MAX_CHARS);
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

  test("two workers creating the key at once publish one complete key and both keep writing", async () => {
    process.env.FLAIR_SEARCH_TRACE = "1";
    _resetSearchTraceForTests();
    marker();

    for (let round = 0; round < 5; round++) {
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const labels = ["a", "b"];
      const workers = labels.map((label) => new Worker(new URL(KEY_WRITER, import.meta.url), {
        workerData: { root, gate, label, deadlineMs: 20_000 },
      }));
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0, workers.length);
      const results = await Promise.all(workers.map((worker) => new Promise<any>((resolve, reject) => {
        worker.on("message", (m) => { if (m?.kind === "done") resolve(m); });
        worker.once("error", reject);
      })));
      for (const worker of workers) await worker.terminate();

      for (const result of results) {
        expect(result.keyLength, `${result.label} ended with a ${result.keyLength}-byte key`).toBe(32);
        expect(result.stats.errors).toBe(0);
        expect(result.stats.stopped).toBe(false);
        expect(result.line.trim().split("\n").length).toBe(1);
      }
      expect(results[0].keyHex).toBe(results[1].keyHex);
      expect(readdirSync(join(root, SEARCH_TRACE_DIR)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    }
  }, 120_000);
});
