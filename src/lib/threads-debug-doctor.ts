/**
 * threads-debug-doctor.ts — the `flair doctor` check of the saved
 * `threads.debug` value in `<dataDir>/harper-config.yaml`.
 *
 * The check reads that file only, never the running process; a missing or
 * unparsable file reads as unverified. `flair doctor --fix` rewrites a
 * `debug: true` line under a plain `threads:` line (no inline value, anchor or
 * tag on it) to `false` when the edited file re-reads with `threads.debug`
 * false; it refuses other forms and leaves the file unchanged. Another spelling
 * Harper reads as `threads.debug` (a top-level `threads_debug`, or either key in
 * another letter case) with a value other than false or null fails with a manual
 * remedy, and `--fix` refuses.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { load as parseYaml } from "js-yaml";

/** The filename this check reads `threads.debug` from, under the instance data dir. */
export const THREADS_DEBUG_CONFIG_FILENAME = "harper-config.yaml";

/** `<dataDir>/harper-config.yaml`. */
export function threadsDebugConfigPath(dataDir: string): string {
  return join(dataDir, THREADS_DEBUG_CONFIG_FILENAME);
}

/**
 * The saved `threads.debug` value: absent (the key or the `threads` section
 * is missing), null (an explicit null), a boolean, or any other present
 * value — a mapping, a string, a number, a list. An unreadable or unparsable
 * file is its own result — never "absent" and never a pass.
 */
export type ThreadsDebugValue =
  | { kind: "absent" }
  | { kind: "null" }
  | { kind: "boolean"; value: boolean }
  | { kind: "other"; value: unknown };

export type ThreadsDebugRead =
  | { kind: "ok"; value: ThreadsDebugValue }
  | { kind: "unreadable"; reason: string };

function threadsDebugValue(config: unknown): ThreadsDebugValue {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return { kind: "absent" };
  const threads = (config as Record<string, unknown>).threads;
  if (threads === null || typeof threads !== "object" || Array.isArray(threads)) return { kind: "absent" };
  if (!("debug" in threads)) return { kind: "absent" };
  const debug = (threads as Record<string, unknown>).debug;
  if (debug === null || debug === undefined) return { kind: "null" };
  if (typeof debug === "boolean") return { kind: "boolean", value: debug };
  return { kind: "other", value: debug };
}

/** A short description of a non-boolean `threads.debug` value, for the fail detail. */
function describeValue(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (value !== null && typeof value === "object") return "a mapping";
  if (typeof value === "string") return `a string (${JSON.stringify(value)})`;
  if (typeof value === "number") return `a number (${String(value)})`;
  return `a ${typeof value}`;
}

type ParsedConfigRead =
  | { kind: "unreadable"; reason: string }
  | { kind: "ok"; config: Record<string, unknown>; text: string; stat: Stats; metadataChangedDuringRead: boolean };

/** Read and parse `dataDir`'s Harper configuration, keeping the raw mapping. */
function parseThreadsDebugConfig(dataDir: string): ParsedConfigRead {
  const path = threadsDebugConfigPath(dataDir);
  let text: string;
  let stat: Stats;
  let metadataChangedDuringRead = false;
  try {
    const readFd = openSync(path, "r");
    try {
      stat = fstatSync(readFd);
      text = fsOps.readConfigText(readFd);
      const postReadStat = fstatSync(readFd);
      metadataChangedDuringRead =
        postReadStat.mode !== stat.mode ||
        postReadStat.uid !== stat.uid ||
        postReadStat.gid !== stat.gid;
    } finally {
      closeSync(readFd);
    }
  } catch {
    return { kind: "unreadable", reason: `${path} could not be read` };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return { kind: "unreadable", reason: `${path} is not valid YAML` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unreadable", reason: `${path} did not parse to a configuration object` };
  }
  return { kind: "ok", config: parsed as Record<string, unknown>, text, stat, metadataChangedDuringRead };
}

/** Read the saved `threads.debug` from `dataDir`'s Harper configuration. */
export function readThreadsDebug(dataDir: string): ThreadsDebugRead {
  const parsed = parseThreadsDebugConfig(dataDir);
  if (parsed.kind === "unreadable") return { kind: "unreadable", reason: parsed.reason };
  return { kind: "ok", value: threadsDebugValue(parsed.config) };
}

/** A key Harper's flattenConfig maps onto `threads_debug`, other than the exact `threads.debug`. */
interface ThreadsDebugSpelling {
  /** The key as written in the file, e.g. `threads_debug` or `Threads.Debug`. */
  spelling: string;
  value: unknown;
}

/**
 * Every spelling in `config` that Harper's flattenConfig also reads as
 * `threads_debug`, except the exact `threads` → `debug` pair: a top-level key
 * lowercasing to `threads_debug`, a top-level key lowercasing to `threads` (but
 * not exactly `threads`) holding a key lowercasing to `debug`, and a non-exact
 * `debug` key inside the exact `threads` mapping.
 */
function otherThreadsDebugSpellings(config: Record<string, unknown>): ThreadsDebugSpelling[] {
  const spellings: ThreadsDebugSpelling[] = [];
  for (const [key, value] of Object.entries(config)) {
    const lower = key.toLowerCase();
    if (lower === "threads_debug") {
      spellings.push({ spelling: key, value });
      continue;
    }
    if (lower !== "threads") continue;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      if (childKey.toLowerCase() !== "debug") continue;
      if (key === "threads" && childKey === "debug") continue;
      spellings.push({ spelling: `${key}.${childKey}`, value: childValue });
    }
  }
  return spellings;
}

/** A spelling only turns the debugger on when its value is neither `false` nor `null`. */
function spellingIsOn(value: unknown): boolean {
  return value !== false && value !== null;
}

/** The C1 fail detail for the first spelling that is not explicitly off. */
function spellingDetail(path: string, spelling: ThreadsDebugSpelling): string {
  return `${path} sets ${spelling.spelling} to ${describeValue(spelling.value)}, which Harper reads as threads.debug; edit the file to remove it, keeping threads.debug false or absent, then restart Flair`;
}

/** One doctor verdict for the saved thread-debugger setting. */
export interface ThreadsDebugCheck {
  status: "ok" | "fail" | "warn";
  detail: string;
  remedy?: string;
}

/**
 * The doctor verdict for the saved thread-debugger setting.
 *
 * OK only when `threads.debug` is absent, null, or boolean `false`. Any
 * other present value — `true`, a mapping such as `debug:` with `port: 9229`
 * under it, a string such as "true", a number — is FAIL. An unreadable or
 * unparsable file is a warn (unverified), never a fail.
 */
export function threadsDebugCheck(dataDir: string): ThreadsDebugCheck {
  const path = threadsDebugConfigPath(dataDir);
  const parsed = parseThreadsDebugConfig(dataDir);
  if (parsed.kind === "unreadable") {
    return { status: "warn", detail: `thread debugger state unverified: ${parsed.reason}` };
  }
  const spelling = otherThreadsDebugSpellings(parsed.config).find((entry) => spellingIsOn(entry.value));
  if (spelling) {
    return { status: "fail", detail: spellingDetail(path, spelling) };
  }
  const value = threadsDebugValue(parsed.config);
  if (value.kind === "boolean" && value.value === true) {
    if (!fixCanEdit(path)) {
      return {
        status: "fail",
        detail: `${path} sets threads.debug to true in a form flair doctor --fix does not edit; edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value`,
      };
    }
    return {
      status: "fail",
      detail: `${path} sets threads.debug to true; run flair doctor --fix, then restart Flair to apply it unless the launch configuration sets threads.debug to another value`,
    };
  }
  if (value.kind === "other") {
    return {
      status: "fail",
      detail: `${path} sets threads.debug to ${describeValue(value.value)}; edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value`,
    };
  }
  return {
    status: "ok",
    detail:
      value.kind === "boolean" && value.value === false
        ? `${path} sets threads.debug to false`
        : value.kind === "null"
          ? `${path} sets threads.debug to null`
          : `${path} does not set threads.debug`,
  };
}

export interface ThreadsDebugFixResult {
  /** True only when this call rewrote the file. */
  changed: boolean;
  path: string;
  message: string;
  error?: "unreadable" | "unparsable" | "not-located" | "write-failed";
}

function ownerLabelForUid(uid: number): string {
  try {
    const passwd = readFileSync("/etc/passwd", "utf-8");
    for (const line of passwd.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const fields = line.split(":");
      if (fields.length >= 3 && fields[2] === String(uid) && fields[0]) {
        return `${fields[0]} (uid ${uid})`;
      }
    }
  } catch {
    // Non-POSIX or unreadable /etc/passwd: fall back to the numeric uid.
  }
  return `uid ${uid}`;
}

export interface ThreadsDebugFsOps {
  readConfigText: (fd: number) => string;
  openSync: typeof openSync;
  fchownSync: typeof fchownSync;
  fstatSync: typeof fstatSync;
  fchmodSync: typeof fchmodSync;
  writeFileSync: typeof writeFileSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const defaultFsOps: ThreadsDebugFsOps = {
  readConfigText: (fd) => readFileSync(fd, "utf-8"),
  openSync,
  fchownSync,
  fstatSync,
  fchmodSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
};

let fsOps: ThreadsDebugFsOps = defaultFsOps;

/** @internal Test hook to override filesystem operations. */
export function setThreadsDebugFsForTests(overrides: Partial<ThreadsDebugFsOps> | null): void {
  fsOps = overrides ? { ...defaultFsOps, ...overrides } : defaultFsOps;
}

/**
 * Set `threads.debug` to `false` in `dataDir`'s Harper configuration. The
 * edit rewrites only a `debug:` key at the `threads` section's direct child
 * indent; for valid UTF-8 configuration files, every other byte is unchanged.
 * When no such key can be rewritten in place — the section is inline, empty, or
 * the key is absent or nested — the fix refuses and the file is left
 * byte-for-byte as it was: it never appends a second `debug:` key.
 */
export function fixThreadsDebug(dataDir: string): ThreadsDebugFixResult {
  const path = threadsDebugConfigPath(dataDir);
  const parsed = parseThreadsDebugConfig(dataDir);
  if (parsed.kind === "unreadable") {
    return { changed: false, path, message: parsed.reason, error: "unreadable" };
  }
  const spelling = otherThreadsDebugSpellings(parsed.config).find((entry) => spellingIsOn(entry.value));
  if (spelling) {
    return { changed: false, path, message: spellingDetail(path, spelling), error: "not-located" };
  }
  const value = threadsDebugValue(parsed.config);
  if (value.kind !== "boolean" || value.value !== true) {
    return { changed: false, path, message: `${path} does not set threads.debug to true` };
  }
  const next = setThreadsDebugFalse(parsed.text);
  if (next === null) {
    return { changed: false, path, message: `could not locate threads.debug in ${path}`, error: "not-located" };
  }
  let reparsed: unknown;
  try {
    reparsed = parseYaml(next);
  } catch {
    return { changed: false, path, message: `the edit to ${path} did not parse`, error: "unparsable" };
  }
  const reparsedValue = threadsDebugValue(reparsed);
  if (reparsedValue.kind !== "boolean" || reparsedValue.value !== false) {
    return { changed: false, path, message: `the edit to ${path} did not turn threads.debug off`, error: "not-located" };
  }
  const reparsedSpelling =
    reparsed !== null && typeof reparsed === "object" && !Array.isArray(reparsed)
      ? otherThreadsDebugSpellings(reparsed as Record<string, unknown>).find((entry) => spellingIsOn(entry.value))
      : undefined;
  if (reparsedSpelling) {
    return { changed: false, path, message: spellingDetail(path, reparsedSpelling), error: "not-located" };
  }
  if (parsed.metadataChangedDuringRead) {
    return { changed: false, path, message: `${path} could not be written`, error: "write-failed" };
  }
  let targetPath: string;
  const targetStat = parsed.stat;
  try {
    targetPath = realpathSync(path);
  } catch {
    return { changed: false, path, message: `${path} could not be written`, error: "write-failed" };
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && targetStat.uid !== currentUid) {
    const owner = ownerLabelForUid(targetStat.uid);
    return {
      changed: false,
      path,
      message: `${path} is owned by ${owner}; run flair doctor --fix as ${owner}`,
      error: "write-failed",
    };
  }
  try {
    const mode = targetStat.mode & 0o777;
    const tempPath = join(dirname(targetPath), `.harper-config.yaml.tmp-${randomBytes(8).toString("hex")}`);
    let fd: number | undefined;
    let created = false;
    try {
      // Requests mode 0600 at creation and, on POSIX, verifies the original
      // numeric UID and GID before applying the original permission bits.
      fd = fsOps.openSync(tempPath, "wx", 0o600);
      created = true;
      fsOps.fchownSync(fd, targetStat.uid, targetStat.gid);
      const cur = fsOps.fstatSync(fd);
      if (cur.uid !== targetStat.uid || cur.gid !== targetStat.gid) {
        throw new Error(`cannot preserve owner/group ${targetStat.uid}:${targetStat.gid}`);
      }
      fsOps.fchmodSync(fd, mode);
      fsOps.writeFileSync(fd, next, "utf-8");
      fsOps.fsyncSync(fd);
      const openFd = fd;
      fd = undefined;
      fsOps.closeSync(openFd);
      const checkFd = openSync(targetPath, "r");
      let curTargetStat: Stats;
      let curTargetText: string;
      try {
        curTargetStat = fstatSync(checkFd);
        curTargetText = readFileSync(checkFd, "utf-8");
      } finally {
        closeSync(checkFd);
      }
      if (
        curTargetStat.dev !== targetStat.dev ||
        curTargetStat.ino !== targetStat.ino ||
        curTargetStat.mode !== targetStat.mode ||
        curTargetStat.uid !== targetStat.uid ||
        curTargetStat.gid !== targetStat.gid ||
        curTargetText !== parsed.text
      ) {
        throw new Error("target changed before rename");
      }
      fsOps.renameSync(tempPath, targetPath);
    } catch (writeErr) {
      if (fd !== undefined) {
        try { fsOps.closeSync(fd); } catch { /* preserve write error */ }
      }
      if (created) {
        try { fsOps.unlinkSync(tempPath); } catch { /* best effort */ }
      }
      throw writeErr;
    }
  } catch {
    return { changed: false, path, message: `${path} could not be written`, error: "write-failed" };
  }
  return { changed: true, path, message: `Set threads.debug to false in ${path}; a restart applies it unless the launch configuration sets threads.debug to another value.` };
}

/**
 * Whether `--fix` can rewrite the saved `threads.debug: true` in `path`: the
 * same edit and re-parse check `fixThreadsDebug` runs before it writes.
 */
function fixCanEdit(path: string): boolean {
  try {
    const text = readFileSync(path, "utf-8");
    const parsed = parseYaml(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (otherThreadsDebugSpellings(parsed as Record<string, unknown>).some((entry) => spellingIsOn(entry.value))) {
      return false;
    }
    const next = setThreadsDebugFalse(text);
    if (next === null) return false;
    const reparsed = threadsDebugValue(parseYaml(next));
    return reparsed.kind === "boolean" && reparsed.value === false;
  } catch {
    return false;
  }
}

/**
 * The file text with `threads.debug` set to `false`, or null when the key is
 * not in a form this edit can change. Only that line's value changes. A `debug:`
 * key at a deeper indent (nested under a child mapping) is never rewritten,
 * and no `debug:` key is ever appended — a key that cannot be rewritten in
 * place means the whole edit is refused.
 */
function setThreadsDebugFalse(text: string): string | null {
  const rawLines = text.split("\n");
  const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const threadsIndex = lines.findIndex((line) => /^threads\s*:/.test(line));
  if (threadsIndex === -1) return null;

  const header = lines[threadsIndex];
  const afterColon = header.slice(header.indexOf(":") + 1).trim();
  if (afterColon !== "" && !afterColon.startsWith("#")) {
    // An inline mapping (`threads: { debug: true }`) — not the block shape
    // Harper writes. Leave it alone rather than rewrite unrelated bytes.
    return null;
  }

  // The block runs until the next line that is non-blank, non-comment, and not
  // indented. Comment lines inside the block are skipped, never a boundary.
  let blockEnd = lines.length;
  for (let i = threadsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (/^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) {
      blockEnd = i;
      break;
    }
  }

  // The block's direct child indent: the indent of its first non-blank,
  // non-comment line. An empty block has no direct child to rewrite.
  let indent = "";
  for (let i = threadsIndex + 1; i < blockEnd; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (/^\s*#/.test(line)) continue;
    indent = /^(\s+)/.exec(line)?.[1] ?? "";
    break;
  }
  if (indent === "") return null;

  // Rewrite only a `debug:` key at the block's direct child indent.
  for (let i = threadsIndex + 1; i < blockEnd; i += 1) {
    if (!lines[i].startsWith(indent)) continue;
    const match = /^(debug\s*:\s*)([^\s#]+)(.*)$/.exec(lines[i].slice(indent.length));
    if (match && /^true$/i.test(match[2])) {
      const hadCr = rawLines[i].endsWith("\r");
      rawLines[i] = `${indent}${match[1]}false${match[3]}${hadCr ? "\r" : ""}`;
      return rawLines.join("\n");
    }
  }

  // No direct-child `debug:` key this edit can place: refuse, never append.
  return null;
}

/**
 * The `--fix` step for the thread-debugger check, as the doctor command should
 * print it: `print` is "ok" when the file was rewritten, "warn" when the fix
 * refused with a fixable error, and "none" when there is nothing to say — a
 * missing or unreadable file is the check's own unverified warning, not a fix
 * failure, and a file that is already off has nothing to fix.
 */
export function runThreadsDebugFix(dataDir: string): ThreadsDebugFixResult & { print: "ok" | "warn" | "none" } {
  const fix = fixThreadsDebug(dataDir);
  if (fix.changed) return { ...fix, print: "ok" };
  if (fix.error && fix.error !== "unreadable") return { ...fix, print: "warn" };
  return { ...fix, print: "none" };
}
