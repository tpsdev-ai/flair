#!/usr/bin/env node
/**
 * Remove a search trace after its capture window has ended (flair#3405).
 *
 * The script removes the switch, waits until the trace directory stops
 * changing, validates every immediate child, unlinks the children and removes
 * the directory. It records the deletion in
 * `<dataDir>/search-trace-deletions.jsonl`, outside the trace directory.
 *
 * A child that is a link, a directory or an unknown name is refused and named,
 * and nothing is deleted. A trace directory that is a link is refused.
 *
 * node scripts/search-trace-delete.mjs <data-dir>
 *
 * Exit 0 when the trace is removed or was absent, or 2 for a usage or input
 * error. The journal never holds query text, qh values, ids or key bytes.
 */
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SEARCH_TRACE_SWITCH = "search-trace.on";
export const SEARCH_TRACE_DIR = "search-trace";
export const DELETION_JOURNAL = "search-trace-deletions.jsonl";

const KEY_FILE = "hmac-key";
const LINE_FILE = /^\d+-\d+\.jsonl$/;
const QUERY_FILE = /^\d+-\d+\.query\.jsonl$/;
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
  if (stats.isDirectory()) return "a directory";
  if (stats.isFIFO()) return "a named pipe";
  if (stats.isSocket()) return "a socket";
  if (stats.isBlockDevice()) return "a block device";
  if (stats.isCharacterDevice()) return "a character device";
  return "not a regular file";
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

/** Wait until two consecutive samples are identical, within a fixed bound. */
async function waitForStable(dirPath, intervalMs, maxMs, onSample) {
  const deadline = Date.now() + maxMs;
  let previous = sampleDirectory(dirPath);
  let samples = 1;
  onSample?.({ count: samples, stable: false });
  if (previous === "absent") return { samples, absent: true };
  while (true) {
    if (Date.now() >= deadline) {
      throw refuse(
        "TRACE_DID_NOT_SETTLE",
        dirPath,
        `the trace directory did not settle within ${maxMs} ms`,
      );
    }
    await sleep(intervalMs);
    const current = sampleDirectory(dirPath);
    samples += 1;
    if (current === "absent") {
      onSample?.({ count: samples, stable: false });
      return { samples, absent: true };
    }
    const stable = current !== null && current === previous;
    onSample?.({ count: samples, stable });
    if (stable) return { samples, absent: false };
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

/** Counts and metadata only: no line, query entry or key byte is copied out. */
function summarizeEntries(entries) {
  const counts = { files: entries.length, bytes: 0, lines: 0, queryEntries: 0, markers: 0 };
  const schemaVersions = new Set();
  const buildCommits = new Set();
  let capMarker = false;
  for (const entry of entries) {
    counts.bytes += entry.size;
    if (entry.kind === "key") continue;
    const text = readFileSync(entry.path, "utf8");
    const rows = text.split("\n");
    if (text.endsWith("\n")) rows.pop();
    for (const row of rows) {
      if (row.trim() === "") continue;
      if (entry.kind === "query") counts.queryEntries += 1;
      else counts.lines += 1;
      let parsed;
      try {
        parsed = JSON.parse(row);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (typeof parsed.kind === "string") {
        counts.markers += 1;
        if (parsed.kind === "cap") capMarker = true;
      }
      if (Number.isSafeInteger(parsed.schemaVersion)) schemaVersions.add(parsed.schemaVersion);
      if (typeof parsed.buildCommit === "string") buildCommits.add(parsed.buildCommit);
    }
  }
  return {
    counts,
    schemaVersions: [...schemaVersions].sort((a, b) => a - b),
    buildCommits: [...buildCommits].sort(),
    capMarker,
  };
}

function totalThreshold(env) {
  const raw = env.FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES;
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value)) return value;
  }
  return DEFAULT_TOTAL_BYTES;
}

function appendJournal(journalPath, entry) {
  const existing = lstatOrNull(journalPath);
  if (existing !== null && !existing.isFile()) {
    throw refuse("JOURNAL_NOT_REGULAR_FILE", journalPath, "the deletion journal is not a regular file");
  }
  const fd = openSync(journalPath, "a", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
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

export async function deleteSearchTrace(options) {
  const dataDir = resolve(options.dataDir);
  const hooks = options.hooks ?? {};
  const switchPath = join(dataDir, SEARCH_TRACE_SWITCH);
  const dirPath = join(dataDir, SEARCH_TRACE_DIR);
  const removedSwitch = removeSwitch(switchPath);
  hooks.afterSwitchRemoved?.({ switchPath, removed: removedSwitch });

  if (traceDirectoryState(dirPath) === null) {
    return { removed: false, samples: 0, passes: 0, reason: null, journal: null };
  }

  const grace = await waitForStable(
    dirPath,
    options.graceIntervalMs ?? GRACE_INTERVAL_MS,
    options.graceMaxMs ?? GRACE_MAX_MS,
    hooks.onSample,
  );
  if (grace.absent) {
    return { removed: false, samples: grace.samples, passes: 0, reason: null, journal: null };
  }

  const uid = process.getuid();
  let entries = validateEntries(dirPath, uid);
  if (entries === null) {
    return { removed: false, samples: grace.samples, passes: 0, reason: null, journal: null };
  }

  const startedAt = new Date().toISOString();
  const summary = summarizeEntries(entries);
  const reason = summary.capMarker
    ? "cap"
    : summary.counts.bytes >= totalThreshold(process.env)
      ? "total"
      : "time";
  const journal = join(dataDir, DELETION_JOURNAL);
  appendJournal(journal, {
    schemaVersion: 1,
    status: "pending",
    startedAt,
    reason,
    counts: summary.counts,
    schemaVersions: summary.schemaVersions,
    buildCommits: summary.buildCommits,
  });

  const maxPasses = options.maxPasses ?? MAX_PASSES;
  let pass = 0;
  while (true) {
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
    entries = validateEntries(dirPath, uid) ?? [];
  }

  appendJournal(journal, {
    schemaVersion: 1,
    status: "completed",
    startedAt,
    completedAt: new Date().toISOString(),
    reason,
    counts: summary.counts,
    schemaVersions: summary.schemaVersions,
    buildCommits: summary.buildCommits,
  });
  return { removed: true, samples: grace.samples, passes: pass, reason, journal };
}

export async function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("search-trace-delete: usage: node scripts/search-trace-delete.mjs <data-dir>\n");
    return 2;
  }
  try {
    const result = await deleteSearchTrace({ dataDir: argv[0] });
    if (result.removed) process.stdout.write(`search-trace-delete: removed ${resolve(argv[0], SEARCH_TRACE_DIR)}\n`);
    else process.stdout.write(`search-trace-delete: no trace directory in ${resolve(argv[0])}\n`);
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
