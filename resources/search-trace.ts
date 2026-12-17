/**
 * search-trace.ts — the opt-in search trace for recall evaluation (flair#3405).
 *
 * Availability: `FLAIR_SEARCH_TRACE=1` and a `search-trace.on` marker in the
 * instance data directory. The marker is checked when a session starts, when a
 * search is recorded, and before each line/query pair is appended, so removing
 * it disables new records in that worker without a restart. The marker opens a
 * window: it counts as absent when its modification time is more than
 * `FLAIR_SEARCH_TRACE_WINDOW_HOURS` hours old, or more than five minutes ahead
 * of the clock. Touching the file re-opens the window for workers that are
 * still running, and the writer never modifies it.
 *
 * A worker awaiting admission sums the sizes of the regular files in the trace
 * directory before its first write. It is admitted when the sum is below
 * `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` and the window check after the sum
 * succeeds; a direct child that is not a regular file is refused. A refusal at
 * admission creates no key and no output. A listing or child lstat failure
 * during the pre-admission scan, or a switch lookup failure when that flush
 * starts, stops the worker with one stderr line and no marker. An interrupted
 * admission can retry; after admission the total is not checked again.
 *
 * One line file and one query-text file per worker thread live under
 * `<dataDir>/search-trace/`. The line file holds ids, filters and metadata and
 * omits the query field; the query text goes to the separate query file, keyed
 * by the same `qh`.
 *
 * The per-file limit applies to entry bytes. If the next entry would exceed
 * either limit and the switch remains active, the worker stops. Terminal
 * markers are best effort and may exceed the limit. A refusal can interrupt
 * marker writing. Appends run synchronously in a deferred callback, and
 * `record()` only checks the marker and queues the entry: the initiating search
 * does not await its own writes, though that deferred synchronous work can
 * still occupy the worker. A full buffer counts
 * dropped entries. Reporting the count requires tracing to remain enabled,
 * sufficient space and a successful write.
 * A refusal stops this writer. The key and earlier entries can remain.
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
  readdirSync,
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
export const SEARCH_TRACE_WINDOW_HOURS_ENV = "FLAIR_SEARCH_TRACE_WINDOW_HOURS";
export const SEARCH_TRACE_MAX_TOTAL_BYTES_ENV = "FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES";
/** Query text is truncated where the embedding input is truncated. */
export const QUERY_TEXT_MAX_CHARS = 8000;
/** Bounded in-memory buffer, in lines, per worker. */
export const SEARCH_TRACE_BUFFER_MAX = 1000;
/** Default entry-byte cap per file. */
export const SEARCH_TRACE_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Default lifetime of the switch, in hours. The window is checked when a pair is admitted; an admitted pair may finish. */
export const SEARCH_TRACE_DEFAULT_WINDOW_HOURS = 168;
/**
 * Default total threshold for admitting a worker awaiting admission: 2 GiB.
 * A worker is admitted when its scan of the regular files directly in the
 * trace directory reports a total below this threshold and the following
 * window check succeeds. The per-file limit applies to entry bytes and the
 * total threshold stops new workers; a directory can exceed the threshold by
 * the output of workers already admitted.
 */
export const SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/** A switch whose modification time is more than this far ahead of the clock counts as absent. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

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
  admitted: boolean;
  refused: boolean;
  stopped: boolean;
  flushScheduled: boolean;
}

/** A failed trace check. */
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

interface TraceFsHooks {
  open?: (path: string, flags: number, mode?: number) => number;
  close?: (fd: number) => void;
  unlink?: (path: string) => void;
  fstat?: (fd: number) => Stats;
  lstatSwitch?: (path: string) => Stats;
  readdir?: (path: string) => string[];
  lstatChild?: (path: string) => Stats;
}

// Test-only: intercept opens, closes, unlinks and the switch lstat.
let fsHooks: TraceFsHooks | null = null;
// Test-only: the O_NOFOLLOW value the capability check sees (null = real).
let noFollowOverride: number | undefined | null = null;

function openTrace(path: string, flags: number, mode?: number): number {
  return fsHooks?.open ? fsHooks.open(path, flags, mode) : openSync(path, flags, mode);
}

function closeTrace(fd: number): void {
  if (fsHooks?.close) fsHooks.close(fd);
  else closeSync(fd);
}

function unlinkTrace(path: string): void {
  if (fsHooks?.unlink) fsHooks.unlink(path);
  else unlinkSync(path);
}

function lstatSwitch(path: string): Stats {
  return fsHooks?.lstatSwitch ? fsHooks.lstatSwitch(path) : lstatSync(path);
}

function fstatTrace(fd: number): Stats {
  return fsHooks?.fstat ? fsHooks.fstat(fd) : fstatSync(fd);
}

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

/** Check the switch with lstat. A regular switch may have other hard links. */
function markerPresent(): boolean {
  const path = markerPath();
  let st: Stats;
  try {
    st = lstatSwitch(path);
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (!st.isFile()) {
    throw new SearchTraceRefusal(path, "the switch file must be a regular file");
  }
  return switchInWindow(st);
}

/** A window setting that is not a positive safe integer of hours means the default. The window is checked when a pair is admitted; an admitted pair may finish. */
function windowMs(): number {
  const hours = positiveIntegerSetting(SEARCH_TRACE_WINDOW_HOURS_ENV, SEARCH_TRACE_DEFAULT_WINDOW_HOURS);
  const ms = hours * 60 * 60 * 1000;
  return Number.isFinite(ms) ? ms : SEARCH_TRACE_DEFAULT_WINDOW_HOURS * 60 * 60 * 1000;
}

/**
 * Two comparisons on the switch's modification time: it counts as absent when
 * the time is more than five minutes ahead of the clock, or when its age
 * exceeds the window.
 */
function switchInWindow(st: Stats): boolean {
  const now = Date.now();
  if (st.mtimeMs > now + FUTURE_SKEW_MS) return false;
  return now - st.mtimeMs <= windowMs();
}

/** The search path catches switch errors. The writer rechecks the switch. */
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
  const noFollow = noFollowOverride === null ? O_NOFOLLOW : (noFollowOverride ?? 0);
  return noFollow !== 0 && typeof process.getuid === "function";
}

function hasGroupOrOtherBits(st: Stats): boolean {
  return (st.mode & 0o077) !== 0;
}

/** Create the directory if absent and check it before opening trace files. */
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
  if ((st.mode & 0o7777) !== 0o700) {
    throw new SearchTraceRefusal(dir, "the trace directory must have mode 0700");
  }
}

/** Check type, owner and mode. Only outputs require a single link. */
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
  if ((st.mode & 0o7777) !== 0o600) {
    throw new SearchTraceRefusal(path, "the trace file must have mode 0600");
  }
  if (singleLink && st.nlink !== 1) {
    throw new SearchTraceRefusal(path, "the trace file must have exactly one link");
  }
}

/**
 * A setting whose trimmed text is decimal digits with a positive safe integer
 * value; any other text means the fallback. The digit check comes first because
 * Number() rounds some fractions, such as 0.99999999999999999, to an integer.
 */
function positiveIntegerSetting(name: string, fallback: number): number {
  const text = (process.env[name] ?? "").trim();
  if (!/^[0-9]+$/.test(text)) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** A per-file cap that is not a positive safe integer means the default. */
function maxBytes(): number {
  return positiveIntegerSetting(SEARCH_TRACE_MAX_BYTES_ENV, SEARCH_TRACE_DEFAULT_MAX_BYTES);
}

/** A total cap that is not a positive safe integer means the default. */
function maxTotalBytes(): number {
  return positiveIntegerSetting(SEARCH_TRACE_MAX_TOTAL_BYTES_ENV, SEARCH_TRACE_DEFAULT_MAX_TOTAL_BYTES);
}

/**
 * Total size of the regular files directly in the trace directory. Any
 * non-regular direct child is refused, including at this worker's own output
 * and key paths: the sum cannot be trusted, and a path the writer does not
 * understand is never counted as zero. The later descriptor checks still apply.
 */
function traceDirTotalBytes(w: TraceWriter): number {
  const dir = traceDirPath();
  let names: string[];
  try {
    names = fsHooks?.readdir ? fsHooks.readdir(dir) : readdirSync(dir);
  } catch (err: any) {
    if (err?.code === "ENOENT") return 0;
    throw err;
  }
  let total = 0;
  for (const name of names) {
    const childPath = join(dir, name);
    let st: Stats;
    try {
      st = fsHooks?.lstatChild ? fsHooks.lstatChild(childPath) : lstatSync(childPath);
    } catch (err: any) {
      // The file vanished between the listing and the lstat: nothing to count.
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (!st.isFile()) {
      throw new SearchTraceRefusal(childPath, "every entry in the trace directory must be a regular file");
    }
    total += st.size;
  }
  return total;
}

function getWriter(): TraceWriter {
  if (writer) return writer;
  // Process launch time, approximated once per worker module instance.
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
    admitted: false,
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

/** Report the checked path and rule on stderr. */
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
    // Truncation is best effort.
  }
}

/** One write call; anything short of the whole buffer is a failed write. */
function writeWhole(fd: number, data: Uint8Array | string, path: string, singleLink: boolean): void {
  const buffer = typeof data === "string" ? Buffer.from(data) : data;
  const before = fstatTrace(fd);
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

/** Open the key with O_NOFOLLOW and validate the descriptor. */
function readKeyFile(keyPath: string): Buffer | null {
  let fd: number;
  try {
    fd = openTrace(keyPath, OPEN_READ_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    if (err?.code === "ELOOP") {
      throw new SearchTraceRefusal(keyPath, "the key file must not be a symbolic link");
    }
    throw err;
  }
  let failed = false;
  try {
    const st = fstatTrace(fd);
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
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      closeSync(fd);
    } catch (err) {
      if (!failed) throw err;
    }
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
    const fd = openTrace(tempPath, OPEN_CREATE_EXCLUSIVE, 0o600);
    createdTemp = true;
    let failed = false;
    try {
      writeWhole(fd, key, tempPath, false);
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      try {
        closeSync(fd);
      } catch (err) {
        if (!failed) throw err;
      }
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

/** Create exclusively or append without O_CREAT. */
function openOutput(path: string, create: boolean): OpenOutput {
  if (!create) {
    try {
      return { fd: openTrace(path, OPEN_APPEND_NOFOLLOW), created: false };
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
    return { fd: openTrace(path, OPEN_CREATE_EXCLUSIVE, 0o600), created: true };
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

/** Check the descriptors for this entry before writing it. */
function writePair(w: TraceWriter, line: string, query: string | null): void {
  const lineOut = openOutput(w.linePath, !w.lineCreated);
  let queryOut: OpenOutput | null = null;
  let admitted = false;
  let primaryFailed = false;
  try {
    validateDescriptor(fstatTrace(lineOut.fd), w.linePath, true);
    if (query !== null) {
      queryOut = openOutput(w.queryPath, !w.queryCreated);
      validateDescriptor(fstatTrace(queryOut.fd), w.queryPath, true);
    }
    admitted = true;
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    if (!admitted) {
      let closeErr: unknown = null;
      try {
        closeTrace(lineOut.fd);
      } catch (err) {
        closeErr = err;
      }
      if (queryOut) {
        try {
          closeTrace(queryOut.fd);
        } catch (err) {
          closeErr ??= err;
        }
      }
      // Try to remove only the outputs created by this call.
      if (lineOut.created) unlinkQuietly(w.linePath);
      if (queryOut?.created) unlinkQuietly(w.queryPath);
      if (!primaryFailed && closeErr) throw closeErr;
    }
  }
  if (lineOut.created) w.lineCreated = true;
  if (queryOut?.created) w.queryCreated = true;
  primaryFailed = false;
  try {
    writeWhole(lineOut.fd, line, w.linePath, true);
    w.lineBytes += Buffer.byteLength(line);
    if (queryOut && query !== null) {
      writeWhole(queryOut.fd, query, w.queryPath, true);
      w.queryBytes += Buffer.byteLength(query);
    }
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    let closeErr: unknown = null;
    try {
      closeTrace(lineOut.fd);
    } catch (err) {
      closeErr = err;
    }
    if (queryOut) {
      try {
        closeTrace(queryOut.fd);
      } catch (err) {
        closeErr ??= err;
      }
    }
    if (!primaryFailed && closeErr) throw closeErr;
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
  let primaryFailed = false;
  try {
    writeWhole(out.fd, data, path, true);
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    try {
      closeSync(out.fd);
    } catch (err) {
      if (!primaryFailed) throw err;
    }
  }
  return Buffer.byteLength(data);
}

/** Validate the open output descriptor before returning its size. */
function traceFileSize(path: string): number {
  let fd: number;
  try {
    fd = openTrace(path, OPEN_READ_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      throw new SearchTraceRefusal(path, "the output file is missing and is not re-created");
    }
    if (err?.code === "ELOOP") {
      throw new SearchTraceRefusal(path, "the output file must not be a symbolic link");
    }
    throw err;
  }
  let primaryFailed = false;
  try {
    const st = fstatTrace(fd);
    validateDescriptor(st, path, true);
    return st.size;
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    try {
      closeSync(fd);
    } catch (err) {
      if (!primaryFailed) throw err;
    }
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkTrace(path);
  } catch {
    // A failed unlink does not change the refusal.
  }
}

function markerLine(kind: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ schemaVersion: 1, kind, ...extra })}\n`;
}

/** Cap markers are best effort. */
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

async function flush(w: TraceWriter): Promise<void> {
  if (writer !== w || w.stopped) return;
  try {
    if (!linkAndOwnerChecksAvailable()) {
      throw new SearchTraceRefusal(
        traceDirPath(),
        "link and owner checks unavailable on this platform",
      );
    }
    if (!markerPresent()) {
      w.pending.length = 0;
      w.dropped = 0;
      return;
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
  // A worker is admitted when its scan reports a total below the threshold and
  // the following window check succeeds. Admission refusal creates no key or
  // output. Successful admission ends total checks. Window checks continue.
  if (!w.admitted) {
    if (traceDirTotalBytes(w) >= maxTotalBytes()) {
      throw new SearchTraceRefusal(traceDirPath(), "the trace total byte threshold is reached");
    }
    if (!markerPresent()) {
      w.pending.length = 0;
      w.dropped = 0;
      return;
    }
    w.admitted = true;
  }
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
    // Check both byte limits before writing the entry.
    if (w.lineBytes + lineBytes > cap || w.queryBytes + queryBytes > cap) {
      // An absent switch here (expired during the flush) is not a refusal:
      // write nothing and leave the worker unlatched, so a later touch resumes.
      if (!markerPresent()) {
        w.pending.length = 0;
        w.dropped = 0;
        break;
      }
      writeCapMarker(w);
      w.stopped = true;
      break;
    }
    writePair(w, entry.line, entry.query);
  }
}

/** The error marker is best effort. */
function failWrite(w: TraceWriter): void {
  w.errors += 1;
  w.stopped = true;
  w.pending.length = 0;
  w.dropped = 0;
  // A listing or child lstat failure during the pre-admission scan, or a switch
  // lookup failure when the flush starts, stops the worker with one stderr line
  // and no marker, like a threshold refusal. The directory may already exist
  // because this flush created it.
  if (!w.admitted) {
    const dir = traceDirPath();
    process.stderr.write(
      `search-trace: refusing to trace ${escapePathForLine(dir)}: the trace directory could not be checked before admission\n`,
    );
    return;
  }
  let marked: boolean;
  try {
    marked = markerPresent();
  } catch (err) {
    if (err instanceof SearchTraceRefusal) refuseTrace(w, err);
    return;
  }
  if (!marked) return;
  try {
    ensureTraceDir();
    if (w.lineCreated && traceFileSize(w.linePath) !== w.lineBytes) return;
    const data = markerLine("error", { marker: "write-error" });
    w.lineBytes += appendOutput(w, "line", data);
  } catch (err) {
    if (err instanceof SearchTraceRefusal) {
      refuseTrace(w, err);
      return;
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
  fsHooks = null;
  noFollowOverride = null;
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

/** Test-only: intercept opens, closes, unlinks and the switch lstat. */
export function _setSearchTraceFsForTests(hooks: TraceFsHooks | null): void {
  fsHooks = hooks;
}

/** Test-only: the O_NOFOLLOW value the capability check sees (null = real). */
export function _setSearchTraceNoFollowForTests(value: number | undefined | null): void {
  noFollowOverride = value;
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

/** Test-only: the three effective settings, parsed the writer's own way. */
export function _searchTraceSettingsForTests(): {
  windowMs: number;
  maxBytes: number;
  maxTotalBytes: number;
} {
  return { windowMs: windowMs(), maxBytes: maxBytes(), maxTotalBytes: maxTotalBytes() };
}

/** Test-only: the current writer's configured output paths. */
export function _searchTracePathsForTests(): { linePath: string; queryPath: string } {
  const w = getWriter();
  return { linePath: w.linePath, queryPath: w.queryPath };
}
