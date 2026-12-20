#!/usr/bin/env node
/**
 * Remove a search trace (flair#3405). The command can end an active capture.
 *
 * On the normal deletion path it removes the switch after checking it is a
 * regular file; journal validation precedes switch removal. It then waits until
 * two consecutive samples of the trace directory match, validates every
 * immediate child, unlinks the children and removes the directory. It records
 * the deletion in `<dataDir>/search-trace-deletions.jsonl`, outside the trace
 * directory.
 *
 * A validation refusal removes no trace child in that pass; a later pass can
 * refuse after earlier passes deleted children. A child that is a symbolic
 * link, a directory or an unknown name is refused and named. A symbolic link
 * at the trace directory is refused.
 *
 * When the trace directory is absent and the journal's last entry is a valid
 * pending entry, the next run records a completion from that entry's validated
 * fields and then continues the normal path: an absent directory ends the run
 * after the switch is removed. Reconciliation excludes later-pass additions:
 * its counts come from the first validated inventory, which can include files
 * that arrived during the initial settling, and files added after it and
 * removed in later passes are not counted.
 *
 * node scripts/search-trace-delete.mjs <data-dir>
 *
 * Exit 0 when the trace is removed or was absent, or 2 for a usage or input
 * error. The journal holds counts, the schema versions and build commits
 * selected from trace records, cap observations and an observed reason (`cap`,
 * `total` or `unknown`). It excludes query text, query hashes (`qh`), search,
 * agent and result ids and key bytes from the fields it writes from trace
 * records. It does hold the run's own `runId`, and recovery copies that field.
 * Existing rows are not rewritten.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SEARCH_TRACE_SWITCH = "search-trace.on";
export const SEARCH_TRACE_DIR = "search-trace";
export const DELETION_JOURNAL = "search-trace-deletions.jsonl";

const KEY_FILE = "hmac-key";
const LINE_FILE = /^\d+-\d+\.jsonl$/;
const QUERY_FILE = /^\d+-\d+\.query\.jsonl$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const JOURNAL_SCHEMA_VERSION = 1;
const DEFAULT_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const GRACE_INTERVAL_MS = 250;
const GRACE_MAX_MS = 30_000;
const MAX_PASSES = 3;

export class SearchTraceDeleteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SearchTraceDeleteError";
    this.code = code;
  }
}

function refuse(code, path, message) {
  return new SearchTraceDeleteError(code, `${path}: ${message}`);
}

function kindOf(stats) {
  if (stats.isFile()) return "a regular file";
  if (stats.isDirectory()) return "a directory";
  if (stats.isFIFO()) return "a named pipe";
  if (stats.isSocket()) return "a socket";
  if (stats.isBlockDevice()) return "a block device";
  if (stats.isCharacterDevice()) return "a character device";
  return "an unsupported file type";
}

/** lstat, with ENOENT as a definite "absent" and every other failure thrown. */
function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/** The writer's terminal cap marker, as `markerLine` writes it into either output. */
function isCapMarkerRecord(parsed) {
  return (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    parsed.schemaVersion === JOURNAL_SCHEMA_VERSION &&
    parsed.kind === "cap" &&
    parsed.marker === "byte-cap-reached"
  );
}

/** Counts and metadata only: no line, query entry or key byte is copied out. */
function summarizeEntries(entries) {
  const counts = { files: entries.length, bytes: 0, lines: 0, queryEntries: 0 };
  const schemaVersions = new Set();
  const buildCommits = new Set();
  let capMarker = false;
  let capMarkerRecords = 0;
  for (const entry of entries) {
    counts.bytes += entry.size;
    if (entry.kind === "key") continue;
    const text = readFileSync(entry.path, "utf8");
    const rows = text.split("\n");
    if (text.endsWith("\n")) rows.pop();
    for (const row of rows) {
      if (row.trim() === "") continue;
      let parsed;
      try {
        parsed = JSON.parse(row);
      } catch {
        parsed = null;
      }
      // The writer attempts a cap marker in both output files; neither
      // counts as a query entry or a line.
      if (isCapMarkerRecord(parsed)) {
        capMarker = true;
        capMarkerRecords += 1;
        continue;
      }
      if (entry.kind === "query") {
        // Query records hold text and `qh`; none of it is copied out.
        counts.queryEntries += 1;
        continue;
      }
      counts.lines += 1;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      // A line record contributes build metadata when it is a version-1 object
      // with a 40-hex `buildCommit` string; this does not establish that the
      // object is a genuine writer record.
      if (parsed.schemaVersion !== JOURNAL_SCHEMA_VERSION) continue;
      schemaVersions.add(parsed.schemaVersion);
      if (typeof parsed.buildCommit === "string" && COMMIT_PATTERN.test(parsed.buildCommit)) {
        buildCommits.add(parsed.buildCommit);
      }
    }
  }
  return {
    counts,
    schemaVersions: [...schemaVersions].sort((a, b) => a - b),
    buildCommits: [...buildCommits].sort(),
    capMarker,
    capMarkerRecords,
  };
}

function emptySummary() {
  return {
    counts: { files: 0, bytes: 0, lines: 0, queryEntries: 0 },
    schemaVersions: [],
    buildCommits: [],
    capMarker: false,
    capMarkerRecords: 0,
  };
}

/** Add one pass's inventory to the deletion accounting for the run. */
function addSummary(total, pass) {
  for (const key of Object.keys(total.counts)) total.counts[key] += pass.counts[key];
  for (const version of pass.schemaVersions) {
    if (!total.schemaVersions.includes(version)) total.schemaVersions.push(version);
  }
  total.schemaVersions.sort((a, b) => a - b);
  for (const commit of pass.buildCommits) {
    if (!total.buildCommits.includes(commit)) total.buildCommits.push(commit);
  }
  total.buildCommits.sort();
  total.capMarkerRecords += pass.capMarkerRecords;
  if (pass.capMarker) total.capMarker = true;
}

/** Same parser as the trace writer: decimal digits with a positive value. */
function positiveIntegerSetting(env, name, fallback) {
  const text = env[name] ?? "";
  if (!/^[0-9]+$/.test(text)) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function totalThreshold(env) {
  return positiveIntegerSetting(env, "FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES", DEFAULT_TOTAL_BYTES);
}

export function _totalThresholdForTests(env = process.env) {
  return totalThreshold(env);
}

/** `cap` and `total` are recorded only when observed; otherwise `unknown`. */
function deletionReason(summary, threshold) {
  if (summary.capMarker) return "cap";
  if (summary.counts.bytes >= threshold) return "total";
  return "unknown";
}

function removeSwitch(switchPath) {
  const stats = lstatOrNull(switchPath);
  if (stats === null) return false;
  if (stats.isSymbolicLink()) {
    throw refuse("SWITCH_IS_LINK", switchPath, "the switch is a symbolic link, not a regular file");
  }
  if (!stats.isFile()) {
    throw refuse("SWITCH_NOT_REGULAR_FILE", switchPath, `the switch is ${kindOf(stats)}, not a regular file`);
  }
  unlinkSync(switchPath);
  return true;
}

function traceDirectoryState(dirPath) {
  const stats = lstatOrNull(dirPath);
  if (stats === null) return null;
  if (stats.isSymbolicLink()) {
    throw refuse("TRACE_DIRECTORY_IS_LINK", dirPath, "the trace directory is a symbolic link");
  }
  if (!stats.isDirectory()) {
    throw refuse("TRACE_DIRECTORY_NOT_DIRECTORY", dirPath, `the trace directory is ${kindOf(stats)}, not a directory`);
  }
  return stats;
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** Entry names plus every child's mtime and ctime; null while a child vanishes. */
export function _sampleDirectoryForTests(dirPath) {
  return sampleDirectory(dirPath);
}

function sampleDirectory(dirPath) {
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (err) {
    if (err?.code === "ENOENT") return "absent";
    throw err;
  }
  const parts = [];
  for (const name of names.sort()) {
    let stats;
    try {
      stats = lstatSync(join(dirPath, name), { bigint: true });
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    parts.push(`${name}\u0000${stats.mtimeNs}\u0000${stats.ctimeNs}`);
  }
  return parts.join("\u0001");
}

/** Wait until two consecutive samples are identical, within a monotonic bound. */
async function waitForStable(dirPath, intervalMs, maxMs, onSample, clock) {
  const now = clock ?? (() => process.hrtime.bigint());
  const deadline = now() + BigInt(maxMs) * 1_000_000n;
  let previous = sampleDirectory(dirPath);
  let samples = 1;
  onSample?.({ count: samples, stable: false });
  if (previous === "absent") return { samples, absent: true };
  while (true) {
    if (now() >= deadline) {
      throw refuse(
        "TRACE_DID_NOT_SETTLE",
        dirPath,
        `the trace directory did not settle within ${maxMs} ms`,
      );
    }
    const remainingMs = Number((deadline - now()) / 1_000_000n);
    await sleep(Math.max(1, Math.min(intervalMs, remainingMs)));
    const current = sampleDirectory(dirPath);
    samples += 1;
    if (current === "absent") {
      onSample?.({ count: samples, stable: false });
      return { samples, absent: true };
    }
    const stable = current !== null && current === previous;
    onSample?.({ count: samples, stable });
    if (stable) {
      if (now() > deadline) {
        throw refuse(
          "TRACE_DID_NOT_SETTLE",
          dirPath,
          `the trace directory did not settle within ${maxMs} ms`,
        );
      }
      return { samples, absent: false };
    }
    previous = current;
  }
}

function classifyName(name) {
  if (name === KEY_FILE) return "key";
  if (QUERY_FILE.test(name)) return "query";
  if (LINE_FILE.test(name)) return "line";
  return "unknown";
}

function validateEntries(dirPath, uid) {
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const entries = [];
  for (const name of names.sort()) {
    const entryPath = join(dirPath, name);
    let stats;
    try {
      stats = lstatSync(entryPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (stats.isSymbolicLink()) {
      throw refuse("TRACE_ENTRY_IS_LINK", entryPath, "entry is a symbolic link; the link target is never deleted");
    }
    if (!stats.isFile()) {
      throw refuse("TRACE_ENTRY_NOT_FILE", entryPath, `entry is ${kindOf(stats)}, not a regular file`);
    }
    const kind = classifyName(name);
    if (kind === "unknown") {
      throw refuse("TRACE_ENTRY_UNKNOWN", entryPath, "unknown entry in the trace directory");
    }
    if (stats.uid !== uid) {
      throw refuse("TRACE_ENTRY_OWNER", entryPath, `entry is owned by uid ${stats.uid}, not the process user`);
    }
    if ((stats.mode & 0o077) !== 0) {
      throw refuse("TRACE_ENTRY_PERMISSIONS", entryPath, "entry has group or other permission bits");
    }
    if (kind !== "key" && stats.nlink !== 1) {
      throw refuse("TRACE_ENTRY_LINKS", entryPath, `output file has ${stats.nlink} links; expected exactly one`);
    }
    entries.push({ name, path: entryPath, kind, size: stats.size });
  }
  return entries;
}

function assertJournalDescriptor(fd, journalPath) {
  const stats = fstatSync(fd);
  if (!stats.isFile()) {
    throw refuse("JOURNAL_NOT_REGULAR_FILE", journalPath, "the deletion journal is not a regular file");
  }
  if (stats.uid !== process.getuid()) {
    throw refuse("JOURNAL_OWNER", journalPath, "the deletion journal is not owned by the process user");
  }
  if ((stats.mode & 0o077) !== 0) {
    throw refuse("JOURNAL_PERMISSIONS", journalPath, "the deletion journal has group or other permission bits");
  }
  if (stats.nlink !== 1) {
    throw refuse("JOURNAL_LINKS", journalPath, `the deletion journal has ${stats.nlink} links; expected exactly one`);
  }
}

/** Read and validate the journal; a partial last line is refused, not repaired. */
function readJournal(journalPath) {
  const stats = lstatOrNull(journalPath);
  if (stats === null) return { exists: false, entries: [] };
  if (stats.isSymbolicLink()) {
    throw refuse("JOURNAL_IS_LINK", journalPath, "the deletion journal is a symbolic link");
  }
  if (!stats.isFile()) {
    throw refuse("JOURNAL_NOT_REGULAR_FILE", journalPath, "the deletion journal is not a regular file");
  }
  if (stats.uid !== process.getuid()) {
    throw refuse("JOURNAL_OWNER", journalPath, "the deletion journal is not owned by the process user");
  }
  if ((stats.mode & 0o077) !== 0) {
    throw refuse("JOURNAL_PERMISSIONS", journalPath, "the deletion journal has group or other permission bits");
  }
  if (stats.nlink !== 1) {
    throw refuse("JOURNAL_LINKS", journalPath, `the deletion journal has ${stats.nlink} links; expected exactly one`);
  }
  let text;
  try {
    text = readFileSync(journalPath, "utf8");
  } catch (err) {
    throw refuse("JOURNAL_UNREADABLE", journalPath, `cannot read the deletion journal: ${err.message}`);
  }
  if (text.length > 0 && !text.endsWith("\n")) {
    throw refuse(
      "JOURNAL_INTERRUPTED_APPEND",
      journalPath,
      "the last deletion journal entry is incomplete (no trailing newline)",
    );
  }
  const entries = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      throw refuse("JOURNAL_MALFORMED", journalPath, "the deletion journal holds a line that is not JSON");
    }
  }
  return { exists: true, entries };
}

function isThenable(value) {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof value.then === "function"
  );
}

/** Make a new journal's directory entry durable before any trace child goes. */
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one entry completely, sync it, and refuse an unsafe existing journal.
 * Every pending append also syncs the journal's directory, whether the file
 * was just created or already existed, before any trace child is unlinked.
 */
function appendJournal(journalPath, entry, io) {
  const write = io?.write ?? writeSync;
  const sync = io?.sync ?? fsyncSync;
  const syncParent = io?.syncDirectory ?? syncDirectory;
  const created = lstatOrNull(journalPath) === null;
  let fd;
  try {
    fd = openSync(
      journalPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw refuse("JOURNAL_IS_LINK", journalPath, "the deletion journal is a symbolic link");
    }
    throw refuse("JOURNAL_OPEN_FAILED", journalPath, `cannot open the deletion journal: ${err.message}`);
  }
  try {
    assertJournalDescriptor(fd, journalPath);
    if (created) fchmodSync(fd, 0o600);
    const bytes = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      let written;
      try {
        written = write(fd, bytes, offset, bytes.length - offset);
        if (isThenable(written)) {
          throw refuse(
            "JOURNAL_IO_IS_ASYNC",
            journalPath,
            "journalIo.write returned a thenable; the override must be synchronous",
          );
        }
      } catch (err) {
        if (err instanceof SearchTraceDeleteError) throw err;
        throw refuse(
          "JOURNAL_WRITE_FAILED",
          journalPath,
          `cannot write the ${entry.status} entry: ${err.message}`,
        );
      }
      if (!Number.isSafeInteger(written) || written <= 0) {
        throw refuse(
          "JOURNAL_WRITE_FAILED",
          journalPath,
          `the ${entry.status} entry was not written completely`,
        );
      }
      offset += written;
    }
    try {
      const synced = sync(fd);
      if (isThenable(synced)) {
        throw refuse(
          "JOURNAL_IO_IS_ASYNC",
          journalPath,
          "journalIo.sync returned a thenable; the override must be synchronous",
        );
      }
    } catch (err) {
      if (err instanceof SearchTraceDeleteError) throw err;
      throw refuse(
        "JOURNAL_SYNC_FAILED",
        journalPath,
        `cannot sync the ${entry.status} entry: ${err.message}`,
      );
    }
    if (entry.status === "pending") {
      let syncedDir;
      try {
        syncedDir = syncParent(dirname(journalPath));
      } catch (err) {
        throw refuse(
          "JOURNAL_DIRECTORY_SYNC_FAILED",
          journalPath,
          `cannot sync the journal's directory: ${err.message}`,
        );
      }
      if (isThenable(syncedDir)) {
        throw refuse(
          "JOURNAL_IO_IS_ASYNC",
          journalPath,
          "journalIo.syncDirectory returned a thenable; the override must be synchronous",
        );
      }
    }
  } finally {
    closeSync(fd);
  }
}

function removeEntries(entries, beforeUnlink) {
  for (const entry of entries) {
    beforeUnlink?.(entry);
    try {
      unlinkSync(entry.path);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
}

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RUN_ID_PATTERN = /^[0-9a-f]{16}$/;
const COUNT_KEYS = ["files", "bytes", "lines", "queryEntries"];
const DELETION_REASONS = new Set(["cap", "total", "unknown"]);

function isIsoTimestamp(value) {
  if (typeof value !== "string" || !ISO_PATTERN.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

/** Rebuild a completion from the last pending entry's permitted fields only. */
function pendingCompletion(journalPath, entry) {
  const invalid = (field) =>
    refuse("JOURNAL_ENTRY_INVALID", journalPath, `the last pending entry has an invalid ${field}`);
  if (entry.schemaVersion !== JOURNAL_SCHEMA_VERSION) throw invalid("schemaVersion");
  if (!isIsoTimestamp(entry.startedAt)) throw invalid("startedAt");
  if (typeof entry.runId !== "string" || !RUN_ID_PATTERN.test(entry.runId)) throw invalid("runId");
  if (typeof entry.switchRemoved !== "boolean") throw invalid("switchRemoved");
  if (!DELETION_REASONS.has(entry.reason)) throw invalid("reason");
  if (typeof entry.capMarker !== "boolean") throw invalid("capMarker");
  if (!Number.isSafeInteger(entry.capMarkerRecords) || entry.capMarkerRecords < 0) {
    throw invalid("capMarkerRecords");
  }
  if (entry.totalThresholdBytes !== null && !Number.isSafeInteger(entry.totalThresholdBytes)) {
    throw invalid("totalThresholdBytes");
  }
  const counts = entry.counts;
  if (counts === null || typeof counts !== "object" || Array.isArray(counts)) {
    throw invalid("counts");
  }
  const keys = Object.keys(counts);
  if (keys.length !== COUNT_KEYS.length || !COUNT_KEYS.every((key) => Object.hasOwn(counts, key))) {
    throw invalid("counts");
  }
  for (const key of COUNT_KEYS) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) throw invalid(`counts.${key}`);
  }
  if (!Array.isArray(entry.schemaVersions) || !entry.schemaVersions.every(Number.isSafeInteger)) {
    throw invalid("schemaVersions");
  }
  if (
    !Array.isArray(entry.buildCommits) ||
    !entry.buildCommits.every((commit) => typeof commit === "string" && COMMIT_PATTERN.test(commit))
  ) {
    throw invalid("buildCommits");
  }
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    status: "completed",
    reconciled: true,
    inventory: "pending",
    runId: entry.runId,
    startedAt: entry.startedAt,
    completedAt: new Date().toISOString(),
    switchRemoved: entry.switchRemoved,
    reason: entry.reason,
    capMarker: entry.capMarker,
    capMarkerRecords: entry.capMarkerRecords,
    totalThresholdBytes: entry.totalThresholdBytes,
    counts: {
      files: counts.files,
      bytes: counts.bytes,
      lines: counts.lines,
      queryEntries: counts.queryEntries,
    },
    schemaVersions: [...entry.schemaVersions],
    buildCommits: [...entry.buildCommits],
  };
}

/**
 * Record a completion for a valid last pending entry when the trace directory
 * is absent. Only the journal's last entry can be outstanding: an earlier
 * completion never closes a later pending run.
 */
function reconcileLostCompletion(journalPath, state, dirPath, io) {
  if (!state.exists) return null;
  const last = state.entries[state.entries.length - 1];
  if (!last || last.status !== "pending") return null;
  const completion = pendingCompletion(journalPath, last);
  if (lstatOrNull(dirPath) !== null) return null;
  appendJournal(journalPath, completion, io);
  return completion;
}

export async function deleteSearchTrace(options) {
  const dataDir = resolve(options.dataDir);
  const hooks = options.hooks ?? {};
  const io = options.journalIo;
  const switchPath = join(dataDir, SEARCH_TRACE_SWITCH);
  const dirPath = join(dataDir, SEARCH_TRACE_DIR);
  const journal = join(dataDir, DELETION_JOURNAL);

  const graceIntervalMs = options.graceIntervalMs ?? GRACE_INTERVAL_MS;
  const graceMaxMs = options.graceMaxMs ?? GRACE_MAX_MS;
  if (!Number.isSafeInteger(graceMaxMs) || graceMaxMs <= 0) {
    throw refuse(
      "INVALID_GRACE_MAX_MS",
      dataDir,
      "graceMaxMs must be a positive safe integer",
    );
  }

  const journalState = readJournal(journal);
  // A successful reconciliation continues the normal path: the switch is
  // removed first and an absent trace directory then ends the run.
  const reconciledNow = reconcileLostCompletion(journal, journalState, dirPath, io) !== null;

  const removedSwitch = removeSwitch(switchPath);
  hooks.afterSwitchRemoved?.({ switchPath, removed: removedSwitch });

  if (traceDirectoryState(dirPath) === null) {
    return {
      removed: false,
      samples: 0,
      passes: 0,
      reason: null,
      journal: reconciledNow ? journal : null,
      reconciled: reconciledNow,
      switchRemoved: removedSwitch,
    };
  }

  const grace = await waitForStable(
    dirPath,
    graceIntervalMs,
    graceMaxMs,
    hooks.onSample,
    options.clock,
  );
  if (grace.absent) {
    return {
      removed: false,
      samples: grace.samples,
      passes: 0,
      reason: null,
      journal: reconciledNow ? journal : null,
      reconciled: reconciledNow,
      switchRemoved: removedSwitch,
    };
  }

  const uid = options.uid ?? process.getuid();
  const maxPasses = options.maxPasses ?? MAX_PASSES;
  const threshold = totalThreshold(process.env);
  const startedAt = new Date().toISOString();
  const runId = randomBytes(8).toString("hex");
  const accounting = emptySummary();
  let wrotePending = false;
  let pass = 0;

  while (true) {
    // Every retry pass checks the directory's own state before and after
    // retry settling, so a link present before settling is refused without
    // sampling through it.
    if (wrotePending) {
      if (traceDirectoryState(dirPath) === null) break;
      const settle = await waitForStable(
        dirPath,
        graceIntervalMs,
        graceMaxMs,
        hooks.onSample,
        options.clock,
      );
      if (settle.absent) break;
      if (traceDirectoryState(dirPath) === null) break;
    }
    // The directory is re-checked before every pass, retries included.
    traceDirectoryState(dirPath);
    const entries = validateEntries(dirPath, uid);
    if (entries === null) break;
    const summary = summarizeEntries(entries);
    if (!wrotePending) {
      appendJournal(
        journal,
        {
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          status: "pending",
          runId,
          startedAt,
          switchRemoved: removedSwitch,
          reason: deletionReason(summary, threshold),
          capMarker: summary.capMarker,
          capMarkerRecords: summary.capMarkerRecords,
          totalThresholdBytes: threshold,
          counts: summary.counts,
          schemaVersions: summary.schemaVersions,
          buildCommits: summary.buildCommits,
        },
        io,
      );
      wrotePending = true;
      hooks.afterPending?.({ journal });
    }
    addSummary(accounting, summary);
    removeEntries(entries, hooks.beforeUnlink);
    let removed = false;
    try {
      rmdirSync(dirPath);
      removed = true;
    } catch (err) {
      if (err?.code === "ENOENT") removed = true;
      else if (err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") throw err;
    }
    hooks.afterPass?.({ pass, removed });
    if (lstatOrNull(dirPath) === null) break;
    if (pass >= maxPasses) {
      throw refuse(
        "TRACE_DIRECTORY_NOT_REMOVED",
        dirPath,
        `the trace directory still exists after ${maxPasses + 1} deletion passes`,
      );
    }
    pass += 1;
  }

  if (!wrotePending) {
    return {
      removed: false,
      samples: grace.samples,
      passes: pass,
      reason: null,
      journal: reconciledNow ? journal : null,
      reconciled: reconciledNow,
      switchRemoved: removedSwitch,
    };
  }

  // The completion entry is written only after lstat confirms the path absent.
  if (traceDirectoryState(dirPath) !== null) {
    throw refuse(
      "TRACE_DIRECTORY_NOT_REMOVED",
      dirPath,
      "the trace directory still exists when the run ends",
    );
  }

  const reason = deletionReason(accounting, threshold);
  appendJournal(
    journal,
    {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      status: "completed",
      runId,
      startedAt,
      completedAt: new Date().toISOString(),
      switchRemoved: removedSwitch,
      reason,
      capMarker: accounting.capMarker,
      capMarkerRecords: accounting.capMarkerRecords,
      totalThresholdBytes: threshold,
      counts: accounting.counts,
      schemaVersions: accounting.schemaVersions,
      buildCommits: accounting.buildCommits,
    },
    io,
  );
  return {
    removed: true,
    samples: grace.samples,
    passes: pass,
    reason,
    journal,
    reconciled: reconciledNow,
    switchRemoved: removedSwitch,
  };
}

export async function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("search-trace-delete: usage: node scripts/search-trace-delete.mjs <data-dir>\n");
    return 2;
  }
  try {
    const result = await deleteSearchTrace({ dataDir: argv[0] });
    if (result.reconciled) {
      process.stdout.write(
        `search-trace-delete: recorded the missing completion in ${result.journal}\n`,
      );
    } else if (result.removed) {
      process.stdout.write(`search-trace-delete: removed ${resolve(argv[0], SEARCH_TRACE_DIR)}\n`);
    } else {
      process.stdout.write(`search-trace-delete: no trace directory in ${resolve(argv[0])}\n`);
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`search-trace-delete: ${message}\n`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`search-trace-delete: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
