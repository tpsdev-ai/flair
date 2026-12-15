/**
 * search-trace.ts — the opt-in search trace for recall evaluation (flair#3405).
 *
 * The trace is available only when the instance started with
 * `FLAIR_SEARCH_TRACE=1` (the value is read once, at first use) and it WRITES
 * only while a `search-trace.on` marker exists in the instance data directory.
 * The marker is re-checked on every append (one stat), so deleting it stops
 * writing at the next search without a restart.
 *
 * One line file and one query-text file per worker thread live under
 * `<dataDir>/search-trace/`. The line file holds ids and metadata only; the
 * query text goes to the separate query file, keyed by the same `qh`.
 *
 * Appends are asynchronous and bounded: `record()` performs only the marker
 * stat and never throws. A full buffer drops the line and the drop is recorded as a
 * marker line on the next flush. A per-file byte cap attempts a final marker
 * line in both files and stops that worker. A write error is counted and stops
 * the worker.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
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
export const SEARCH_TRACE_QUERY_MAX_CHARS = 8000;
/** Bounded in-memory buffer, in lines, per worker. */
export const SEARCH_TRACE_BUFFER_MAX = 1000;
/** Per-file byte cap; a start-time override exists for tests and operators. */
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
  /** Synchronous by contract: the search never waits for a trace write. */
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

let availableCache: boolean | undefined;
let writer: TraceWriter | null = null;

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
  const base = `${startMs}-${threadId}`;
  const dir = join(searchTraceDataDir(), SEARCH_TRACE_DIR);
  writer = {
    startMs,
    threadId,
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

function ensureKey(w: TraceWriter): Buffer {
  if (w.key) return w.key;
  const dir = join(searchTraceDataDir(), SEARCH_TRACE_DIR);
  const keyPath = join(dir, SEARCH_TRACE_KEY_FILE);
  try {
    const existing = readFileSync(keyPath);
    if (existing.length > 0) {
      w.key = existing;
      return existing;
    }
  } catch {
    // not published yet
  }

  // Write a complete key to a worker-unique temp file, then publish it with an
  // exclusive link. A reader can only see the published name after the key is
  // complete, so a lost race never observes a zero-byte key.
  const key = randomBytes(32);
  const tempPath = join(
    dir,
    `${SEARCH_TRACE_KEY_FILE}.${process.pid}.${threadId}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeSync(fd, key);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tempPath, keyPath);
      w.key = key;
      return key;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      // Another worker published first; the published key is complete.
      const existing = readFileSync(keyPath);
      if (existing.length !== 32) throw err;
      w.key = existing;
      return existing;
    }
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // already removed (or never created)
    }
  }
}

function appendFile(w: TraceWriter, path: string, created: boolean, data: string): number {
  const fd = openSync(path, created ? "a" : "wx", 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return Buffer.byteLength(data);
}

function markerLine(kind: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ schemaVersion: 1, kind, ...extra })}\n`;
}

function writeCapMarker(w: TraceWriter): void {
  const data = markerLine("cap", { marker: "byte-cap-reached" });
  try {
    ensureDir(w);
    w.lineBytes += appendFile(w, w.linePath, w.lineCreated, data);
    w.lineCreated = true;
  } catch {
    // best effort; the worker is stopping anyway
  }
  try {
    ensureDir(w);
    w.queryBytes += appendFile(w, w.queryPath, w.queryCreated, data);
    w.queryCreated = true;
  } catch {
    // best effort; the worker is stopping anyway
  }
  w.stopped = true;
}

async function flush(w: TraceWriter): Promise<void> {
  if (writer !== w || w.stopped) return;
  // Re-check on every append: deleting the marker stops writing with no restart.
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
      const truncated = item.q.length > SEARCH_TRACE_QUERY_MAX_CHARS;
      const text = truncated ? item.q.slice(0, SEARCH_TRACE_QUERY_MAX_CHARS) : item.q;
      const queryLine = `${JSON.stringify({ qh, text, queryTruncated: truncated })}\n`;
      entries.push({ line, query: queryLine });
    }

    for (const entry of entries) {
      if (w.stopped) break;
      const lineBytes = Buffer.byteLength(entry.line);
      const queryBytes = entry.query === null ? 0 : Buffer.byteLength(entry.query);
      // A line and its query entry are one unit: check BOTH files' room before
      // writing either, so a row is not written just before its other half is
      // refused.
      if (w.lineBytes + lineBytes > cap || w.queryBytes + queryBytes > cap) {
        writeCapMarker(w);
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
    w.errors += 1;
    w.stopped = true;
    try {
      ensureDir(w);
      const data = markerLine("error", { marker: "write-error" });
      w.lineBytes += appendFile(w, w.linePath, w.lineCreated, data);
      w.lineCreated = true;
    } catch {
      // nothing more can be done without failing the search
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

/** Test-only: the exact paths the current worker will write. */
export function _searchTracePathsForTests(): { linePath: string; queryPath: string } {
  const w = getWriter();
  return { linePath: w.linePath, queryPath: w.queryPath };
}
