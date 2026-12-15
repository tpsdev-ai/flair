/**
 * search-trace.ts — the opt-in search trace for recall evaluation (flair#3405).
 *
 * Availability: `FLAIR_SEARCH_TRACE=1` and a `search-trace.on` marker in the
 * instance data directory. The marker is checked when a session starts, on
 * every `record()`, and before each line/query pair is appended, so removing
 * it disables new records in that worker without a restart.
 *
 * One line file and one query-text file per worker thread live under
 * `<dataDir>/search-trace/`. The line file holds ids, filters and metadata and
 * omits the query field; the query text goes to the separate query file, keyed
 * by the same `qh`.
 *
 * The writer checks both files against an entry-byte cap before admitting a
 * pair. A terminal marker may exceed that cap. Appends run synchronously in a
 * deferred callback, and `record()` only checks the marker and queues the
 * entry: the initiating search does not await its own writes, though that
 * deferred synchronous work can still occupy the worker. A full buffer counts
 * dropped entries. Reporting the count requires tracing to remain enabled,
 * sufficient space and a successful write.
 * A write error is counted and stops tracing in that worker only.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import { resolveBuildInfo } from "./build-info.js";

export const SEARCH_TRACE_ENV = "FLAIR_SEARCH_TRACE";
export const SEARCH_TRACE_MARKER = "search-trace.on";
export const SEARCH_TRACE_DIR = "search-trace";
export const SEARCH_TRACE_KEY_FILE = "hmac-key";
export const SEARCH_TRACE_MAX_BYTES_ENV = "FLAIR_SEARCH_TRACE_MAX_BYTES";
/** Query text is truncated where the embedding input is truncated. */
export const QUERY_TEXT_MAX_CHARS = 8000;
/** Bounded in-memory buffer, in lines, per worker. */
export const SEARCH_TRACE_BUFFER_MAX = 1000;
/** Default entry-byte cap per file. */
export const SEARCH_TRACE_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export interface TraceLegEntry {
  id: string;
  updatedAt: string | null;
}

export interface TraceLegs {
  vector: TraceLegEntry[];
  bm25: TraceLegEntry[];
  fused: TraceLegEntry[];
}

export type TracePath = "mcp" | "rest" | "skill";

export interface SearchTraceStart {
  path: TracePath;
  agentId: string;
  q: string;
  mode: string;
  filters: Record<string, unknown>;
}

export interface SearchTraceRecord {
  returned: string[];
  abstained: boolean;
  guarded: boolean;
}

export interface SearchTraceSession {
  captureLegs(legs: TraceLegs): void;
  /** Synchronous by contract: the search does not await a trace write. */
  record(result: SearchTraceRecord): void;
}

interface QueuedTrace extends SearchTraceRecord {
  path: TracePath;
  agentId: string;
  q: string;
  mode: string;
  filters: Record<string, unknown>;
  timestamp: string;
  legs: TraceLegs;
}

interface TraceWriter {
  startMs: number;
  threadId: number;
  linePath: string;
  queryPath: string;
  lineBytes: number;
  queryBytes: number;
  lineCreated: boolean;
  queryCreated: boolean;
  key: Buffer | null;
  pending: QueuedTrace[];
  dropped: number;
  errors: number;
  stopped: boolean;
  flushScheduled: boolean;
}

type WriteFn = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

let availableCache: boolean | undefined;
let writer: TraceWriter | null = null;
let writeTo: WriteFn = writeSync;
let truncateFile = ftruncateSync;
// Test-only: a second worker's id without a second worker (see B6's basename
// test). Null means the real `node:worker_threads` id.
let workerIdOverride: number | null = null;

function currentWorkerId(): number {
  return workerIdOverride ?? threadId;
}

const EMPTY_LEGS: TraceLegs = { vector: [], bm25: [], fused: [] };

function traceAvailable(): boolean {
  if (availableCache === undefined) {
    availableCache = (process.env[SEARCH_TRACE_ENV] ?? "").trim() === "1";
  }
  return availableCache;
}

/** Instance data directory: Harper's ROOTPATH, else flair's default. */
export function searchTraceDataDir(): string {
  const root = (process.env.ROOTPATH ?? "").trim();
  return root !== "" ? root : join(homedir(), ".flair", "data");
}

function markerPresent(): boolean {
  try {
    return statSync(join(searchTraceDataDir(), SEARCH_TRACE_MARKER)).isFile();
  } catch {
    return false;
  }
}

function maxBytes(): number {
  const raw = Number(process.env[SEARCH_TRACE_MAX_BYTES_ENV]);
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : SEARCH_TRACE_DEFAULT_MAX_BYTES;
}

function getWriter(): TraceWriter {
  if (writer) return writer;
  // Process start time, approximated once per worker module instance.
  const startMs = Date.now() - Math.round(process.uptime() * 1000);
  const worker = currentWorkerId();
  const base = `${startMs}-${worker}`;
  const dir = join(searchTraceDataDir(), SEARCH_TRACE_DIR);
  writer = {
    startMs,
    threadId: worker,
    linePath: join(dir, `${base}.jsonl`),
    queryPath: join(dir, `${base}.query.jsonl`),
    lineBytes: 0,
    queryBytes: 0,
    lineCreated: false,
    queryCreated: false,
    key: null,
    pending: [],
    dropped: 0,
    errors: 0,
    stopped: false,
    flushScheduled: false,
  };
  return writer;
}

function scheduleFlush(w: TraceWriter): void {
  if (w.flushScheduled || w.stopped) return;
  w.flushScheduled = true;
  setImmediate(() => {
    w.flushScheduled = false;
    if (writer !== w) return;
    void flush(w);
  });
}

function ensureDir(w: TraceWriter): void {
  mkdirSync(join(searchTraceDataDir(), SEARCH_TRACE_DIR), { recursive: true, mode: 0o700 });
}

/** Attempt to restore the pre-write size after a failed write. */
function truncateTo(fd: number, size: number): void {
  try {
    truncateFile(fd, size);
  } catch {
    // The caller counts the original write failure. Truncation is best-effort.
  }
}

/** One write call; anything short of the whole buffer is a failed write. */
function writeWhole(fd: number, data: Uint8Array | string): void {
  const buffer = typeof data === "string" ? Buffer.from(data) : data;
  const startSize = fstatSync(fd).size;
  let written: number;
  try {
    written = writeTo(fd, buffer, 0, buffer.length);
  } catch (err) {
    truncateTo(fd, startSize);
    throw err;
  }
  if (written !== buffer.length) {
    truncateTo(fd, startSize);
    throw new Error(`search-trace: write returned ${written} of ${buffer.length} bytes`);
  }
}

function ensureKey(w: TraceWriter): Buffer {
  if (w.key) return w.key;
  const dir = join(searchTraceDataDir(), SEARCH_TRACE_DIR);
  const keyPath = join(dir, SEARCH_TRACE_KEY_FILE);
  let existing: Buffer | null = null;
  try {
    existing = readFileSync(keyPath);
  } catch (err: any) {
    // ENOENT permits an exclusive creation attempt. Other read failures stop
    // tracing.
    if (err?.code !== "ENOENT") throw err;
  }
  if (existing) {
    if (existing.length !== 32) {
      throw new Error(`search-trace: existing key is ${existing.length} bytes, not 32`);
    }
    w.key = existing;
    return existing;
  }

  // Write the complete key to a worker-unique temp file, then publish it with
  // an exclusive link. Among cooperating writers the published name appears
  // only after the whole key is there, so a lost race reads a complete key.
  const key = randomBytes(32);
  const tempPath = join(dir, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.${currentWorkerId()}.tmp`);
  // Only a temp file this worker created is removed; a pre-existing path is
  // left alone even though this flush is about to fail.
  let createdTemp = false;
  try {
    const fd = openSync(tempPath, "wx", 0o600);
    createdTemp = true;
    try {
      writeWhole(fd, key);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tempPath, keyPath);
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      // Another writer published first; use the published key if it is whole.
      const published = readFileSync(keyPath);
      if (published.length !== 32) {
        throw new Error(`search-trace: published key is ${published.length} bytes, not 32`);
      }
      w.key = published;
      return published;
    }
    w.key = key;
    return key;
  } finally {
    if (createdTemp) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup: a failed unlink does not prove the file is gone.
      }
    }
  }
}

function appendFile(w: TraceWriter, path: string, created: boolean, data: string): number {
  const fd = openSync(path, created ? "a" : "wx", 0o600);
  try {
    writeWhole(fd, data);
  } finally {
    closeSync(fd);
  }
  return Buffer.byteLength(data);
}

function markerLine(kind: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ schemaVersion: 1, kind, ...extra })}\n`;
}

/** The one final marker line a capped worker may append to each file. */
function writeCapMarker(w: TraceWriter): void {
  const data = markerLine("cap", { marker: "byte-cap-reached" });
  try {
    ensureDir(w);
    w.lineBytes += appendFile(w, w.linePath, w.lineCreated, data);
    w.lineCreated = true;
  } catch {
    w.errors += 1;
  }
  try {
    ensureDir(w);
    w.queryBytes += appendFile(w, w.queryPath, w.queryCreated, data);
    w.queryCreated = true;
  } catch {
    w.errors += 1;
  }
  w.stopped = true;
}

async function flush(w: TraceWriter): Promise<void> {
  if (writer !== w || w.stopped) return;
  // Check the marker before flushing and again before each logical pair.
  if (!markerPresent()) {
    w.pending.length = 0;
    w.dropped = 0;
    return;
  }
  if (w.pending.length === 0 && w.dropped === 0) return;

  const cap = maxBytes();
  try {
    ensureDir(w);
    const key = ensureKey(w);

    const batch = w.pending.splice(0, w.pending.length);
    const dropped = w.dropped;
    w.dropped = 0;

    const entries: { line: string; query: string | null }[] = [];
    if (dropped > 0) entries.push({ line: markerLine("dropped", { dropped }), query: null });

    for (const item of batch) {
      const qh = createHmac("sha256", key).update(item.q).digest("hex");
      const line = `${JSON.stringify({
        schemaVersion: 1,
        buildCommit: resolveBuildInfo()?.commit ?? null,
        retrievalMode: item.mode,
        timestamp: item.timestamp,
        path: item.path,
        agentId: item.agentId,
        filters: item.filters,
        qh,
        legs: item.legs,
        returned: item.returned,
        abstained: item.abstained,
        guarded: item.guarded,
      })}\n`;
      const truncated = item.q.length > QUERY_TEXT_MAX_CHARS;
      const text = truncated ? item.q.slice(0, QUERY_TEXT_MAX_CHARS) : item.q;
      const queryLine = `${JSON.stringify({ qh, text, queryTruncated: truncated })}\n`;
      entries.push({ line, query: queryLine });
    }

    for (const entry of entries) {
      if (w.stopped) break;
      if (!markerPresent()) {
        w.pending.length = 0;
        w.dropped = 0;
        break;
      }
      const lineBytes = Buffer.byteLength(entry.line);
      const queryBytes = entry.query === null ? 0 : Buffer.byteLength(entry.query);
      // A line and its query entry are one unit: check BOTH files' room before
      // writing either, so a row is not written just before its other half is
      // refused. This admission covers capacity only.
      if (w.lineBytes + lineBytes > cap || w.queryBytes + queryBytes > cap) {
        if (markerPresent()) writeCapMarker(w);
        w.stopped = true;
        break;
      }
      w.lineBytes += appendFile(w, w.linePath, w.lineCreated, entry.line);
      w.lineCreated = true;
      if (entry.query !== null) {
        w.queryBytes += appendFile(w, w.queryPath, w.queryCreated, entry.query);
        w.queryCreated = true;
      }
    }
  } catch {
    // Counting and stopping are unconditional; the marker append below is not.
    w.errors += 1;
    w.stopped = true;
    w.pending.length = 0;
    w.dropped = 0;
    if (!markerPresent()) return;
    try {
      if (w.lineCreated && statSync(w.linePath).size !== w.lineBytes) return;
      ensureDir(w);
      const data = markerLine("error", { marker: "write-error" });
      w.lineBytes += appendFile(w, w.linePath, w.lineCreated, data);
      w.lineCreated = true;
    } catch {
      // The failure path is already counted; a search is never failed by it.
    }
  }
}

/**
 * Start a trace for one agent-scoped search. Returns null unless the trace is
 * available and the marker exists, so an off/unmarked instance creates no
 * file, no directory and no key.
 */
export function startSearchTrace(opts: SearchTraceStart): SearchTraceSession | null {
  if (!traceAvailable()) return null;
  if (!markerPresent()) return null;
  if (!opts.q) return null;

  let legs: TraceLegs = EMPTY_LEGS;
  const timestamp = new Date().toISOString();

  return {
    captureLegs(next: TraceLegs): void {
      legs = {
        vector: Array.isArray(next?.vector) ? next.vector : [],
        bm25: Array.isArray(next?.bm25) ? next.bm25 : [],
        fused: Array.isArray(next?.fused) ? next.fused : [],
      };
    },
    record(result: SearchTraceRecord): void {
      if (!markerPresent()) return;
      const w = getWriter();
      if (w.stopped) return;
      if (w.pending.length >= SEARCH_TRACE_BUFFER_MAX) {
        w.dropped += 1;
        return;
      }
      w.pending.push({
        ...result,
        path: opts.path,
        agentId: opts.agentId,
        q: opts.q,
        mode: opts.mode,
        filters: opts.filters,
        timestamp,
        legs,
      });
      scheduleFlush(w);
    },
  };
}

/** Test-only: clear the availability cache and the per-worker writer state. */
export function _resetSearchTraceForTests(): void {
  availableCache = undefined;
  writer = null;
  workerIdOverride = null;
}

/** Test-only: replace the write primitive (inject short writes and failures). */
export function _setSearchTraceWriteForTests(
  fn: WriteFn | null,
  truncate = ftruncateSync,
): void {
  writeTo = fn ?? writeSync;
  truncateFile = truncate;
}

/** Test-only: stand in for a different worker id in the trace file basenames. */
export function _setSearchTraceWorkerIdForTests(id: number | null): void {
  workerIdOverride = id;
}

/** Test-only: flush the current writer's pending entries and wait for it. */
export async function _searchTraceFlushForTests(): Promise<void> {
  if (writer) await flush(writer);
}

/** Test-only: current writer counters. */
export function _searchTraceStatsForTests(): {
  errors: number;
  stopped: boolean;
  dropped: number;
  pending: number;
} {
  const w = writer;
  return {
    errors: w?.errors ?? 0,
    stopped: w?.stopped ?? false,
    dropped: w?.dropped ?? 0,
    pending: w?.pending.length ?? 0,
  };
}

/** Test-only: the current writer's configured output paths. */
export function _searchTracePathsForTests(): { linePath: string; queryPath: string } {
  const w = getWriter();
  return { linePath: w.linePath, queryPath: w.queryPath };
}
