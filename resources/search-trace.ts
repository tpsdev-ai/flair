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
 * A write error is counted and stops tracing in that worker only. A refusal
 * stops further writes by that worker and appends no fallback error or cap
 * marker; a key or entries written before the refusal can remain.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
  type Stats,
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
  refused: boolean;
  stopped: boolean;
  flushScheduled: boolean;
}

/**
 * A path the writer will not follow or write through: a link where a regular
 * file belongs, a directory the wrong user or mode owns, an alias. Distinct
 * from an I/O failure: no fallback error or cap marker is appended and no retry
 * is attempted.
 */
class SearchTraceRefusal extends Error {
  readonly path: string;
  readonly rule: string;

  constructor(path: string, rule: string) {
    super(`search-trace: refusing to trace ${escapePathForLine(path)}: ${rule}`);
    this.name = "SearchTraceRefusal";
    this.path = path;
    this.rule = rule;
  }
}

/** One diagnostic line: CR and LF in a path are escaped, never written raw. */
function escapePathForLine(path: string): string {
  return path.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const OPEN_READ_NOFOLLOW = fsConstants.O_RDONLY | O_NOFOLLOW;
const OPEN_APPEND_NOFOLLOW = fsConstants.O_WRONLY | fsConstants.O_APPEND | O_NOFOLLOW;
const OPEN_CREATE_EXCLUSIVE =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;

type WriteFn = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

let availableCache: boolean | undefined;
let writer: TraceWriter | null = null;
let writeTo: WriteFn = writeSync;
let truncateFile = ftruncateSync;
// Test-only: stand in for the directory creation (see the EEXIST race test).
let makeTraceDir: (path: string) => void = (path) => {
  mkdirSync(path, { mode: 0o700 });
};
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

function markerPath(): string {
  return join(searchTraceDataDir(), SEARCH_TRACE_MARKER);
}

function traceDirPath(): string {
  return join(searchTraceDataDir(), SEARCH_TRACE_DIR);
}

/**
 * The switch must itself be a regular file: a link at the switch is refused,
 * never followed, and a regular file with other hard links is accepted. The
 * check is repeated at session start, on record and on flush, including before
 * each logical entry, so removing the file still turns the trace off without a
 * restart.
 */
function markerPresent(): boolean {
  const path = markerPath();
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (!st.isFile()) {
    throw new SearchTraceRefusal(path, "the switch file must be a regular file");
  }
  return true;
}

/**
 * The search return path only asks whether a session may exist: a switch that
 * is present but not a regular file still yields a session so the refusal is
 * raised and reported from the writer, never from the search.
 */
function markerSeen(): boolean {
  try {
    return markerPresent();
  } catch (err) {
    return err instanceof SearchTraceRefusal;
  }
}

function processUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function ownedByProcessUser(st: Stats): boolean {
  const uid = processUid();
  return uid === null || st.uid === uid;
}

/** The checks need O_NOFOLLOW and process.getuid; without them, refuse. */
function linkAndOwnerChecksAvailable(): boolean {
  return O_NOFOLLOW !== 0 && typeof process.getuid === "function";
}

function hasGroupOrOtherBits(st: Stats): boolean {
  return (st.mode & 0o077) !== 0;
}

/**
 * The trace directory must be a real directory: a directory, not a link to one,
 * owned by the process user, with no group or other permission bits. The check
 * runs with the switch check before every non-empty flush; it is a check, not a
 * write. The directory is created with requested mode 0700 when absent, subject
 * to umask; ancestors of the configured data directory are followed.
 */
function ensureTraceDir(): void {
  const dir = traceDirPath();
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
    try {
      makeTraceDir(dir);
    } catch (mkErr: any) {
      // Another worker may create the directory between the check and the mkdir.
      if (mkErr?.code !== "EEXIST") throw mkErr;
    }
    st = lstatSync(dir);
  }
  if (!st.isDirectory()) {
    throw new SearchTraceRefusal(dir, "the trace directory must be a real directory");
  }
  if (!ownedByProcessUser(st)) {
    throw new SearchTraceRefusal(dir, "the trace directory must be owned by the process user");
  }
  if (hasGroupOrOtherBits(st)) {
    throw new SearchTraceRefusal(dir, "the trace directory must not grant group or other access");
  }
}

/**
 * A descriptor the writer is about to use must be a regular file owned by the
 * process user with no group or other bits. Output files also carry exactly
 * one link; the key's link count is not checked because publication is a
 * link-then-unlink.
 */
function validateDescriptor(st: Stats, path: string, singleLink: boolean): void {
  if (!st.isFile()) {
    throw new SearchTraceRefusal(path, "the trace file must be a regular file");
  }
  if (!ownedByProcessUser(st)) {
    throw new SearchTraceRefusal(path, "the trace file must be owned by the process user");
  }
  if (hasGroupOrOtherBits(st)) {
    throw new SearchTraceRefusal(path, "the trace file must not grant group or other access");
  }
  if (singleLink && st.nlink !== 1) {
    throw new SearchTraceRefusal(path, "the trace file must have exactly one link");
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
  const dir = traceDirPath();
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
    refused: false,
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

/** One refusal is reported per worker, on stderr, naming the path and rule. */
function refuseTrace(w: TraceWriter, refusal: SearchTraceRefusal): void {
  w.refused = true;
  w.stopped = true;
  w.pending.length = 0;
  w.dropped = 0;
  process.stderr.write(`${refusal.message}\n`);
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
function writeWhole(fd: number, data: Uint8Array | string, path: string, singleLink: boolean): void {
  const buffer = typeof data === "string" ? Buffer.from(data) : data;
  const before = fstatSync(fd);
  validateDescriptor(before, path, singleLink);
  const startSize = before.size;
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

/** Open an existing key without following a link and validate the descriptor. */
function readKeyFile(keyPath: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(keyPath, OPEN_READ_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    if (err?.code === "ELOOP") {
      throw new SearchTraceRefusal(keyPath, "the key file must not be a symbolic link");
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    validateDescriptor(st, keyPath, false);
    const bytes = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, bytes, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read !== st.size) {
      throw new Error(`search-trace: key read returned ${read} of ${st.size} bytes`);
    }
    if (bytes.length !== 32) {
      throw new SearchTraceRefusal(keyPath, `the key must be exactly 32 bytes (found ${bytes.length})`);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function ensureKey(w: TraceWriter): Buffer {
  if (w.key) return w.key;
  const dir = traceDirPath();
  const keyPath = join(dir, SEARCH_TRACE_KEY_FILE);
  const existing = readKeyFile(keyPath);
  if (existing) {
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
    const fd = openSync(tempPath, OPEN_CREATE_EXCLUSIVE, 0o600);
    createdTemp = true;
    try {
      writeWhole(fd, key, tempPath, false);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tempPath, keyPath);
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      // Another writer published first; use the published key if it is whole.
      const published = readKeyFile(keyPath);
      if (!published) {
        throw new Error("search-trace: the published key vanished before it could be read");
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

interface OpenOutput {
  fd: number;
  created: boolean;
}

/**
 * Open one trace output. The first open creates exclusively; later opens append
 * and never create, so a missing file means this worker will not re-create it.
 */
function openOutput(path: string, create: boolean): OpenOutput {
  if (!create) {
    try {
      return { fd: openSync(path, OPEN_APPEND_NOFOLLOW), created: false };
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw new SearchTraceRefusal(path, "the output file is missing and is not re-created");
      }
      if (err?.code === "ELOOP") {
        throw new SearchTraceRefusal(path, "the output file must not be a symbolic link");
      }
      throw err;
    }
  }
  try {
    return { fd: openSync(path, OPEN_CREATE_EXCLUSIVE, 0o600), created: true };
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      let st: Stats;
      try {
        st = lstatSync(path);
      } catch {
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new SearchTraceRefusal(path, "the output file must not be a symbolic link");
      }
      if (st.isFile() && st.nlink !== 1) {
        throw new SearchTraceRefusal(path, "the output file must have exactly one link");
      }
      throw new SearchTraceRefusal(path, "an output file already exists at this worker's path");
    }
    if (err?.code === "ELOOP") {
      throw new SearchTraceRefusal(path, "the output file must not be a symbolic link");
    }
    throw err;
  }
}

/**
 * Write one line and, when present, its query entry. An existing line output is
 * validated before a missing query file is created, and both descriptors are
 * validated before either write, so a pair is admitted whole.
 */
function writePair(w: TraceWriter, line: string, query: string | null): void {
  const lineOut = openOutput(w.linePath, !w.lineCreated);
  let queryOut: OpenOutput | null = null;
  let admitted = false;
  try {
    validateDescriptor(fstatSync(lineOut.fd), w.linePath, true);
    if (query !== null) {
      queryOut = openOutput(w.queryPath, !w.queryCreated);
      validateDescriptor(fstatSync(queryOut.fd), w.queryPath, true);
    }
    admitted = true;
  } finally {
    if (!admitted) {
      closeSync(lineOut.fd);
      if (queryOut) closeSync(queryOut.fd);
      // Remove only an output this call created exclusively; a pre-existing
      // file, the key and anything else is left alone.
      if (lineOut.created) unlinkQuietly(w.linePath);
      if (queryOut?.created) unlinkQuietly(w.queryPath);
    }
  }
  if (lineOut.created) w.lineCreated = true;
  if (queryOut?.created) w.queryCreated = true;
  try {
    writeWhole(lineOut.fd, line, w.linePath, true);
    w.lineBytes += Buffer.byteLength(line);
    if (queryOut && query !== null) {
      writeWhole(queryOut.fd, query, w.queryPath, true);
      w.queryBytes += Buffer.byteLength(query);
    }
  } finally {
    closeSync(lineOut.fd);
    if (queryOut) closeSync(queryOut.fd);
  }
}

function appendOutput(w: TraceWriter, kind: "line" | "query", data: string): number {
  const path = kind === "line" ? w.linePath : w.queryPath;
  const create = kind === "line" ? !w.lineCreated : !w.queryCreated;
  const out = openOutput(path, create);
  if (out.created) {
    if (kind === "line") w.lineCreated = true;
    else w.queryCreated = true;
  }
  try {
    writeWhole(out.fd, data, path, true);
  } finally {
    closeSync(out.fd);
  }
  return Buffer.byteLength(data);
}

/** Size of a validated existing output file, opened without following a link. */
function traceFileSize(path: string): number {
  let fd: number;
  try {
    fd = openSync(path, OPEN_READ_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      throw new SearchTraceRefusal(path, "the output file is missing and is not re-created");
    }
    if (err?.code === "ELOOP") {
      throw new SearchTraceRefusal(path, "the output file must not be a symbolic link");
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    validateDescriptor(st, path, true);
    return st.size;
  } finally {
    closeSync(fd);
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // A failed unlink does not change the refusal.
  }
}

function markerLine(kind: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ schemaVersion: 1, kind, ...extra })}\n`;
}

/**
 * The one final marker line a capped worker may append to each file. Each file
 * gets its own attempt, so a failed first marker does not skip the second. A
 * cap refusal still stops the worker.
 */
function writeCapMarker(w: TraceWriter): void {
  const data = markerLine("cap", { marker: "byte-cap-reached" });
  for (const kind of ["line", "query"] as const) {
    try {
      const written = appendOutput(w, kind, data);
      if (kind === "line") w.lineBytes += written;
      else w.queryBytes += written;
    } catch (err) {
      if (err instanceof SearchTraceRefusal) throw err;
      w.errors += 1;
    }
  }
  w.stopped = true;
}

/**
 * The refusal path runs outside failWrite's marker handling: a refusal writes
 * one stderr line and stops further writes by this worker.
 */
async function flush(w: TraceWriter): Promise<void> {
  if (writer !== w || w.stopped) return;
  // The switch and directory checks run before every non-empty flush. They are
  // checks, not writes, and they run before the I/O catch, so a refusal is
  // reported as a refusal and never reaches the fallback error marker.
  try {
    if (!markerPresent()) {
      w.pending.length = 0;
      w.dropped = 0;
      return;
    }
    if (!linkAndOwnerChecksAvailable()) {
      throw new SearchTraceRefusal(
        traceDirPath(),
        "link and owner checks unavailable on this platform",
      );
    }
    if (w.pending.length === 0 && w.dropped === 0) return;
    ensureTraceDir();
  } catch (err) {
    if (err instanceof SearchTraceRefusal) {
      refuseTrace(w, err);
      return;
    }
    failWrite(w);
    return;
  }
  try {
    await flushOnce(w);
  } catch (err) {
    if (err instanceof SearchTraceRefusal) {
      refuseTrace(w, err);
      return;
    }
    failWrite(w);
  }
}

async function flushOnce(w: TraceWriter): Promise<void> {
  const cap = maxBytes();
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
    writePair(w, entry.line, entry.query);
  }
}

/** Count a real I/O failure and append the error marker where it still fits. */
function failWrite(w: TraceWriter): void {
  // Counting and stopping are unconditional; the marker append below is not.
  w.errors += 1;
  w.stopped = true;
  w.pending.length = 0;
  w.dropped = 0;
  let marked: boolean;
  try {
    marked = markerPresent();
  } catch (err) {
    // A refusal met during the fallback is reported as a refusal, not an I/O
    // error marker.
    if (err instanceof SearchTraceRefusal) refuseTrace(w, err);
    return;
  }
  if (!marked) return;
  try {
    // The directory is checked before the size probe, so a linked or replaced
    // trace directory is refused before any output path under it is opened.
    ensureTraceDir();
    if (w.lineCreated && traceFileSize(w.linePath) !== w.lineBytes) return;
    const data = markerLine("error", { marker: "write-error" });
    w.lineBytes += appendOutput(w, "line", data);
  } catch (err) {
    if (err instanceof SearchTraceRefusal) {
      refuseTrace(w, err);
      return;
    }
    // The failure path is already counted; a search is never failed by it.
  }
}

/**
 * Start a trace for one agent-scoped search. Returns null unless the trace is
 * available and the marker exists, so an off/unmarked instance creates no
 * file, no directory and no key.
 */
export function startSearchTrace(opts: SearchTraceStart): SearchTraceSession | null {
  if (!traceAvailable()) return null;
  // Never raise from here: a refused switch yields a session so the writer
  // reports the refusal, and the search itself is unaffected.
  if (!markerSeen()) return null;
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
      if (!markerSeen()) return;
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

/** Test-only: stand in for the trace directory creation. */
export function _setSearchTraceMkdirForTests(fn: ((path: string) => void) | null): void {
  makeTraceDir = fn ?? ((path) => {
    mkdirSync(path, { mode: 0o700 });
  });
}

/** Test-only: flush the current writer's pending entries and wait for it. */
export async function _searchTraceFlushForTests(): Promise<void> {
  if (writer) await flush(writer);
}

/** Test-only: current writer counters. */
export function _searchTraceStatsForTests(): {
  errors: number;
  refused: boolean;
  stopped: boolean;
  dropped: number;
  pending: number;
} {
  const w = writer;
  return {
    errors: w?.errors ?? 0,
    refused: w?.refused ?? false,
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
