/**
 * key-dir.ts — the keys-directory walk shared by `flair keys prune`,
 * `flair doctor` and `flair status` (flair#3077).
 *
 * Prune retains its entry classification; mode checks cover every file with a
 * location's key suffix, because signing can read any such file.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { invalidAgentIdMessage, isValidAgentId } from "./agent-id-rule.js";
import { resolveHome } from "./home.js";

export type KeyDirEntryKind = "dir" | "other" | "key";

export interface KeyDirEntry {
  name: string;
  kind: KeyDirEntryKind;
}

export type KeyDirScan =
  | { state: "ok"; entries: KeyDirEntry[] }
  | { state: "unreadable"; error: unknown };

/** Read the keys directory, following a symlink at keysDir. The caller owns the
 *  "directory absent" decision; this reports only what readdir returned. */
export function scanKeyDir(keysDir: string): KeyDirScan {
  let dirents;
  try {
    dirents = readdirSync(keysDir, { withFileTypes: true });
  } catch (error) {
    return { state: "unreadable", error };
  }
  return {
    state: "ok",
    entries: dirents.map((dirent): KeyDirEntry => {
      if (dirent.isDirectory()) return { name: dirent.name, kind: "dir" };
      if (!dirent.name.endsWith(".key")) return { name: dirent.name, kind: "other" };
      return { name: dirent.name, kind: "key" };
    }),
  };
}

export type KeyModeFinding =
  | { kind: "wide"; path: string; mode: string }
  | { kind: "not-checked"; path: string; reason: string };

/** A directory the CLI signs from, and the filename it looks for there. */
export interface KeyLocation {
  dir: string;
  /** Complete filename suffix after the agent id, including ".key" (e.g. "-priv.key"). */
  suffix: string;
}

/** The ordered locations `resolveKeyPath` tries for an agent id. Read at CALL
 *  time, so `FLAIR_KEY_DIR` set later in the process is seen. */
export function agentKeyLocations(): KeyLocation[] {
  const home = resolveHome();
  const locations: KeyLocation[] = [];
  if (process.env.FLAIR_KEY_DIR) {
    locations.push({ dir: process.env.FLAIR_KEY_DIR, suffix: ".key" });
  }
  locations.push({ dir: join(home, ".flair", "keys"), suffix: ".key" });
  locations.push({ dir: join(home, ".tps", "secrets", "flair"), suffix: "-priv.key" });
  return locations;
}

/** A refusal for an agent id that cannot name a key file: the id is checked
 *  before it is joined into a path. Callers map it to their own error style. */
export class AgentKeyPathRefusal extends Error {
  readonly code = "invalid_agent_id" as const;
  /** The CLI prints the message alone and exits 1 when a command lets it propagate. */
  readonly flairFriendly = true;
  constructor(message: string) {
    super(message);
    this.name = "AgentKeyPathRefusal";
  }
}

/** Apply the shared agent-ID rule to an id a command is about to sign as. */
export function requireAgentId(agentId: string): void {
  if (!isValidAgentId(agentId)) throw new AgentKeyPathRefusal(invalidAgentIdMessage(agentId));
}

/**
 * The private-key path for `agentId`; the shared agent-ID rule runs before
 * the join.
 */
export function agentKeyPath(keysDir: string, agentId: string): string {
  requireAgentId(agentId);
  return join(keysDir, `${agentId}.key`);
}

/** The public-key path for `agentId`; the shared agent-ID rule runs before
 *  the join. */
export function agentPubKeyPath(keysDir: string, agentId: string): string {
  requireAgentId(agentId);
  return join(keysDir, `${agentId}.pub`);
}

/** The path signing reads for `agentId` in `location`. */
export function keyPathIn(location: KeyLocation, agentId: string): string {
  requireAgentId(agentId);
  return join(location.dir, `${agentId}${location.suffix}`);
}


/** The legacy `~/.tps/secrets/flair/<id>-priv.key` signing key for `agentId`;
 *  the shared agent-ID rule runs before the join. */
export function legacyAgentKeyPath(agentId: string): string {
  requireAgentId(agentId);
  return join(resolveHome(), ".tps", "secrets", "flair", `${agentId}-priv.key`);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "lstat failed";
}

/** lstat one key path and report a wide or uncheckable file. No content is read
 *  and no file is changed; entry symlinks are not followed. */
function keyModeFindingForPath(path: string): KeyModeFinding | null {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    return { kind: "not-checked", path, reason: errorCode(error) };
  }
  if (!stats.isFile()) {
    return {
      kind: "not-checked",
      path,
      reason: stats.isSymbolicLink() ? "symbolic link" : "not a regular file",
    };
  }
  if (stats.mode & 0o077) {
    return { kind: "wide", path, mode: (stats.mode & 0o777).toString(8).padStart(4, "0") };
  }
  return null;
}

export interface KeyModeScanResult {
  findings: KeyModeFinding[];
  /** Locations that exist but could not be read; an absent one is silent. */
  unreadable: Array<{ dir: string; code: string }>;
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/** Whether two key-location paths name the same directory entry after resolving symlinks. */
export function sameKeyDir(a: string, b: string): boolean {
  return canonicalDir(a) === canonicalDir(b);
}

/** The mode scan over the standard `resolveKeyPath` locations. A path reached
 *  through two locations (e.g. `FLAIR_KEY_DIR` pointing at the default
 *  directory) is reported once. */
export function scanAgentKeyModes(
  locations: KeyLocation[] = agentKeyLocations(),
): KeyModeScanResult {
  const findings: KeyModeFinding[] = [];
  const unreadable: Array<{ dir: string; code: string }> = [];
  const seenPaths = new Set<string>();
  const seenUnreadable = new Set<string>();
  for (const location of locations) {
    const dirKey = canonicalDir(location.dir);
    const scan = scanKeyDir(location.dir);
    if (scan.state === "unreadable") {
      const code = (scan.error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && !seenUnreadable.has(dirKey)) {
        seenUnreadable.add(dirKey);
        unreadable.push({ dir: location.dir, code: code ?? "error" });
      }
      continue;
    }
    const names = scan.entries.map((e) => e.name).filter((name) => name.endsWith(location.suffix)).sort();
    for (const name of names) {
      const path = join(location.dir, name);
      const pathKey = join(dirKey, name);
      if (seenPaths.has(pathKey)) continue;
      seenPaths.add(pathKey);
      const finding = keyModeFindingForPath(path);
      if (finding) findings.push(finding);
    }
  }
  return { findings, unreadable };
}

/** Code points `escapeTerminalText` renders as `\u{...}`: printing one raw lets
 *  it act on the terminal, and single quotes do not make it printable. */
const TERMINAL_UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]/u;

/** `$'...'` quoting for a path with such a code point, for the shells that read
 *  ANSI-C quoting (bash and zsh). Each escape is printable ASCII and those
 *  shells resolve it back to the same UTF-8 bytes, so on a valid UTF-8 path the
 *  command names the same file even after the whole message is terminal-escaped. */
function ansiCQuotedPath(path: string): string {
  let body = "";
  for (const ch of path) {
    if (ch === "\\") body += "\\\\";
    else if (ch === "'") body += "\\'";
    else if (TERMINAL_UNSAFE.test(ch)) {
      for (const byte of new TextEncoder().encode(ch)) body += `\\x${byte.toString(16).padStart(2, "0")}`;
    } else body += ch;
  }
  return `$'${body}'`;
}

/** POSIX single-quoting for a path used in a command an operator will run. A
 *  relative path that starts with `-` is prefixed with `./`, so the command
 *  does not read it as an option. A path containing a code point that is unsafe
 *  to print uses `$'...'`, which bash and zsh resolve to the same bytes, so the
 *  printed command keeps naming that file. */
export function shellQuotePath(path: string): string {
  const operand = path.startsWith("-") ? `./${path}` : path;
  if (TERMINAL_UNSAFE.test(operand)) return ansiCQuotedPath(operand);
  if (/^[A-Za-z0-9._\-/]+$/.test(operand)) return operand;
  return `'${operand.replace(/'/g, `'\\''`)}'`;
}

/** The one rendering of a finding, so doctor and status cannot word it
 *  differently. The `chmod` remedy shell-quotes the path. */
export function formatKeyModeFinding(finding: KeyModeFinding): string {
  if (finding.kind === "wide") {
    return `agent key file ${finding.path} has mode ${finding.mode}, wider than owner-only — fix: chmod 600 ${shellQuotePath(finding.path)}`;
  }
  return `agent key file ${finding.path} not checked (${finding.reason})`;
}

/** Mode bits carry no owner-only meaning on Windows. */
export function keyModesUnsupported(): boolean {
  return process.platform === "win32";
}

export const KEY_MODES_UNSUPPORTED_MESSAGE = "key file modes are not checked on Windows";

/** The keys directory `~/.flair/keys`, resolved at CALL time. */
export function defaultKeysDir(): string {
  return join(resolveHome(), ".flair", "keys");
}

/** Node-shaped file ids. */
const NODE_KEY_ID_RE = /^flair_[0-9a-f]{8}$/;

/** Match node-shaped ids without a sibling .pub; file type is unproven. */
export function isNodeKeyId(id: string, keysDir: string): boolean {
  if (!NODE_KEY_ID_RE.test(id)) return false;
  return !existsSync(agentPubKeyPath(keysDir, id));
}

/**
 * Partition `.key`-derived ids by file name: an id that `isNodeKeyId` matches
 * (node-shaped, no sibling `.pub`) goes to `nodeKeyIds`, every other id to
 * `agentKeyIds`. Key contents are not read.
 */
export function partitionKeyIds(
  ids: string[],
  keysDir: string,
): { agentKeyIds: string[]; nodeKeyIds: string[] } {
  const agentKeyIds: string[] = [];
  const nodeKeyIds: string[] = [];
  for (const id of ids) {
    (isNodeKeyId(id, keysDir) ? nodeKeyIds : agentKeyIds).push(id);
  }
  return { agentKeyIds, nodeKeyIds };
}
