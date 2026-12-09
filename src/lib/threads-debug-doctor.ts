/**
 * threads-debug-doctor.ts — the `flair doctor` check that reports when the
 * instance's saved Harper configuration leaves the thread debugger on.
 *
 * Harper reads `threads.debug` from `<dataDir>/harper-config.yaml`, the same
 * file it rewrites on every boot. `true` opens the Node inspector and keeps a
 * debug server attached to the worker threads; `false` (Harper's default) and
 * an absent key leave it off. The check reads the saved file, never the
 * running process, so it answers for an instance that is stopped.
 *
 * `flair doctor --fix` sets that one key to `false` by editing the file in
 * place: the rest of the file is left byte-for-byte as it was. Harper applies
 * the setting on its next start, so the fix says a restart applies it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";

/** The file Harper reads `threads.debug` from, under the instance data dir. */
export const THREADS_DEBUG_CONFIG_FILENAME = "harper-config.yaml";

/** `<dataDir>/harper-config.yaml`. */
export function threadsDebugConfigPath(dataDir: string): string {
  return join(dataDir, THREADS_DEBUG_CONFIG_FILENAME);
}

/**
 * The saved `threads.debug` value: `true`, `false`, or `undefined` when the
 * key (or the `threads` section) is absent. An unreadable or unparsable file
 * is its own result — never "absent" and never a pass.
 */
export type ThreadsDebugRead =
  | { kind: "ok"; value: boolean | undefined }
  | { kind: "unreadable"; reason: string };

function threadsDebugValue(config: unknown): boolean | undefined {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
  const threads = (config as Record<string, unknown>).threads;
  if (threads === null || typeof threads !== "object" || Array.isArray(threads)) return undefined;
  const debug = (threads as Record<string, unknown>).debug;
  return typeof debug === "boolean" ? debug : undefined;
}

/** Read the saved `threads.debug` from `dataDir`'s Harper configuration. */
export function readThreadsDebug(dataDir: string): ThreadsDebugRead {
  const path = threadsDebugConfigPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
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
  return { kind: "ok", value: threadsDebugValue(parsed) };
}

/** One doctor verdict for the saved thread-debugger setting. */
export interface ThreadsDebugCheck {
  status: "ok" | "fail" | "warn";
  detail: string;
  remedy?: string;
}

/**
 * The doctor verdict: `fail` names the file and the remedy when
 * `threads.debug` is `true`; `ok` for `false` or an absent key; `warn`
 * (unverified) when the file cannot be read, never `fail` on a read failure.
 */
export function threadsDebugCheck(dataDir: string): ThreadsDebugCheck {
  const path = threadsDebugConfigPath(dataDir);
  const read = readThreadsDebug(dataDir);
  if (read.kind === "unreadable") {
    return { status: "warn", detail: `thread debugger state unverified: ${read.reason}` };
  }
  if (read.value === true) {
    return {
      status: "fail",
      detail: `${path} sets threads.debug to true`,
      remedy: "flair doctor --fix, then a restart applies it",
    };
  }
  return {
    status: "ok",
    detail:
      read.value === false
        ? `${path} sets threads.debug to false`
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

/**
 * Set `threads.debug` to `false` in `dataDir`'s Harper configuration. The
 * edit replaces only that value (or inserts the `debug` key into an existing
 * `threads` section); every other byte of the file is unchanged.
 */
export function fixThreadsDebug(dataDir: string): ThreadsDebugFixResult {
  const path = threadsDebugConfigPath(dataDir);
  const read = readThreadsDebug(dataDir);
  if (read.kind === "unreadable") {
    return { changed: false, path, message: read.reason, error: "unreadable" };
  }
  if (read.value !== true) {
    return { changed: false, path, message: `${path} does not set threads.debug to true` };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return { changed: false, path, message: `${path} could not be read`, error: "unreadable" };
  }
  const next = setThreadsDebugFalse(text);
  if (next === null) {
    return { changed: false, path, message: `could not locate threads.debug in ${path}`, error: "not-located" };
  }
  let reparsed: unknown;
  try {
    reparsed = parseYaml(next);
  } catch {
    return { changed: false, path, message: `the edit to ${path} did not parse`, error: "unparsable" };
  }
  if (threadsDebugValue(reparsed) !== false) {
    return { changed: false, path, message: `the edit to ${path} did not turn threads.debug off`, error: "not-located" };
  }
  try {
    writeFileSync(path, next, "utf-8");
  } catch {
    return { changed: false, path, message: `${path} could not be written`, error: "write-failed" };
  }
  return { changed: true, path, message: `Set threads.debug to false in ${path}; a restart applies it.` };
}

/**
 * The file text with `threads.debug` set to `false`, or null when the key is
 * not in a form this edit can change. Only the value (or one inserted line)
 * differs from `text`; comments, quoting style elsewhere and line endings are
 * preserved.
 */
function setThreadsDebugFalse(text: string): string | null {
  const lines = text.split("\n");
  const threadsIndex = lines.findIndex((line) => /^threads\s*:/.test(line));
  if (threadsIndex === -1) {
    // No `threads` section: add one, keeping the file's final newline.
    const prefix = text.length === 0 || text.endsWith("\n") ? "" : "\n";
    return `${text}${prefix}threads:\n  debug: false\n`;
  }

  const header = lines[threadsIndex];
  const afterColon = header.slice(header.indexOf(":") + 1).trim();
  if (afterColon !== "" && !afterColon.startsWith("#")) {
    // An inline mapping (`threads: { debug: true }`) — not the block shape
    // Harper writes. Leave it alone rather than rewrite unrelated bytes.
    return null;
  }

  // The block runs until the next line that is non-blank and not indented.
  let blockEnd = lines.length;
  for (let i = threadsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) {
      blockEnd = i;
      break;
    }
  }

  // A direct `debug:` key at the section's own child indent.
  for (let i = threadsIndex + 1; i < blockEnd; i += 1) {
    const match = /^(\s*debug\s*:\s*)([^\s#]+)(.*)$/.exec(lines[i]);
    if (match) {
      const nextValue = /^true$/i.test(match[2]) ? "false" : match[2];
      lines[i] = `${match[1]}${nextValue}${match[3]}`;
      return lines.join("\n");
    }
  }

  // No `debug` key: insert one at the end of the section, using the indent of
  // its first child (two spaces when the section is empty).
  let indent = "  ";
  for (let i = threadsIndex + 1; i < blockEnd; i += 1) {
    if (lines[i].trim() === "") continue;
    indent = /^(\s+)/.exec(lines[i])?.[1] ?? indent;
    break;
  }
  lines.splice(blockEnd, 0, `${indent}debug: false`);
  return lines.join("\n");
}
