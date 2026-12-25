/**
 * The one publication primitive for `flair-daemon.json` (flair#3370).
 *
 * Every CLI writer goes through `publishDaemonSidecar`. It binds the record to
 * the named pid's kernel birth time — read here, never supplied by the caller —
 * and to a fresh O_NOFOLLOW, O_NONBLOCK read of `hdb.pid` taken immediately
 * before the rename that commits the record. That read accepts only a regular
 * file of at most 32 bytes: the open does not wait for a FIFO writer, and a
 * FIFO, device or other non-regular file that opens is refused. A refused
 * attempt renames nothing and leaves
 * the previous sidecar bytes in place. When writing, setting the mode,
 * flushing, closing, re-reading `hdb.pid` or renaming fails, the attempt tries
 * to unlink its own temp path; a refusal while checking the data directory,
 * reading the birth time or opening the temp unlinks nothing.
 *
 * The record is `JSON.stringify({ pid, startTimeMs, port, flairVersion },
 * null, 2) + "\n"`. There is no provenance field, no incumbent-validity veto,
 * no generation comparison and no lock: the fresh `hdb.pid` read decides.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";
import { flairHomeDir, isInside, modeWithSpecial } from "./agent-key-file.js";
import { shellQuotePath } from "./key-dir.js";
import { escapeTerminalText } from "./terminal-text.js";
import { readProcessStartTimeMs } from "./process-start-time.js";
import { defaultBoundedReadIo, readBoundedRegularFile, type BoundedReadIo } from "./bounded-regular-file.js";
import { parsePidFileValue, PIDFILE_MAX_BYTES } from "./pidfile-value.js";

export const DAEMON_SIDECAR_FILENAME = "flair-daemon.json";
export const DAEMON_PIDFILE_NAME = "hdb.pid";

const TEMP_PREFIX = `.${DAEMON_SIDECAR_FILENAME}.`;
const TEMP_SUFFIX = ".tmp";
/** The temp inode is created once, exclusively, and never followed. */
const TEMP_OPEN_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
const PIDFILE_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const SIDECAR_MODE = 0o600;

export type DaemonSidecarFailureStage = "data-dir" | "birth" | "temp-open" | "temp-write" | "pidfile" | "rename";

export type DaemonSidecarPublication =
  | { published: true; pid: number; startTimeMs: number; port: number }
  | { published: false; stage: DaemonSidecarFailureStage; reason: string };

/** Filesystem seams; tests drive real publication through these. */
export interface DaemonSidecarIo {
  realpath: (path: string) => string;
  lstat: (path: string) => Stats;
  stat: (path: string) => Stats;
  open: (path: string, flags: number, mode?: number) => number;
  write: (fd: number, data: Uint8Array) => number;
  fchmod: (fd: number, mode: number) => void;
  fsync: (fd: number) => void;
  close: (fd: number) => void;
  fstat: BoundedReadIo["fstat"];
  readInto: BoundedReadIo["readInto"];
  rename: (from: string, to: string) => void;
  unlink: (path: string) => void;
  /** Attempt-specific temp discriminator. */
  tempTag: () => string;
}

export interface PublishDaemonSidecarOptions {
  flairVersion: string;
  /** Kernel birth reader for the named pid. Defaults to the production reader. */
  readStartTime?: (pid: number) => number | null;
  io?: Partial<DaemonSidecarIo>;
}

function defaultIo(): DaemonSidecarIo {
  return {
    realpath: (path) => realpathSync(path),
    lstat: (path) => lstatSync(path),
    stat: (path) => statSync(path),
    open: (path, flags, mode) => openSync(path, flags, mode),
    write: (fd, data) => writeSync(fd, data),
    fchmod: (fd, mode) => fchmodSync(fd, mode),
    fsync: (fd) => fsyncSync(fd),
    close: (fd) => closeSync(fd),
    fstat: defaultBoundedReadIo.fstat,
    readInto: defaultBoundedReadIo.readInto,
    rename: (from, to) => renameSync(from, to),
    unlink: (path) => unlinkSync(path),
    tempTag: () => `${process.pid}.${randomBytes(4).toString("hex")}`,
  };
}

function failureReason(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && code.length > 0) return code;
  const message = (err as { message?: unknown })?.message;
  return typeof message === "string" && message.length > 0 ? message : String(err);
}

function refuse(stage: DaemonSidecarFailureStage, reason: string): DaemonSidecarPublication {
  return { published: false, stage, reason: escapeTerminalText(reason) };
}

/** Unlink this attempt's temp path; no other name in the directory is touched. */
function discardOwnedTemp(io: DaemonSidecarIo, tempPath: string): void {
  try {
    io.unlink(tempPath);
  } catch {
    // Already gone, or the unlink failed; the caller still returns its refusal.
  }
}

function writeAll(io: DaemonSidecarIo, fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = io.write(fd, bytes.subarray(offset));
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error("the sidecar temp accepted no bytes");
    }
    offset += written;
  }
}

/**
 * Publish `flair-daemon.json` for `pid` on `port`, or refuse and leave the
 * previous record alone. A refusal is returned, not thrown.
 */
export function publishDaemonSidecar(
  dataDir: string,
  pid: number,
  port: number,
  options: PublishDaemonSidecarOptions,
): DaemonSidecarPublication {
  const { io, readStartTime } = resolveOptions(options);

  try {
    return publish(dataDir, pid, port, io, readStartTime, options.flairVersion);
  } catch (err) {
    // A seam or an unexpected filesystem error: report it, never crash a start
    // path that must preserve its own error.
    return refuse("temp-write", `the daemon sidecar was not published: ${failureReason(err)}`);
  }
}

/**
 * The rule for the data directory: what is wrong with it and what helps, or null. `refused` holds the
 * write permissions that count.
 */
export function dataDirFault(dir: string, st: Stats, refused: number): string | null {
  if (st.isSymbolicLink()) return `data directory ${escapeTerminalText(dir)} is a symbolic link; see "A symlinked data directory is refused at boot" in docs/upgrade.md`;
  if ((st.mode & refused) === 0) return null;
  const [who, change] = (st.mode & 0o002) !== 0 ? ["world", "go-w"] : ["group", "g-w"];
  const uid = process.getuid?.();
  // In another user's directory the server writes only through the bit that has to go, so its user must own the directory
  // first. This process (`flair doctor`, or root) cannot tell which user that is.
  const lead = uid === undefined || (uid !== 0 && st.uid === uid) ? "Run"
    : "Make the user that runs the server its owner (chown), then run";
  return `data directory ${escapeTerminalText(dir)} is ${who}-writable, so Flair keeps no process record there. ` +
    `${lead} chmod ${change} ${shellQuotePath(dir)}; the server needs no restart`;
}

/**
 * Remove the group's write permission from the user's own data directory in the flair home: a server that
 * no `flair` command starts keeps the mode the umask gave it (flair#3585). Any other directory is left as it is.
 */
function tightenOwnDataDir(io: DaemonSidecarIo, dir: string, checked: Stats): void {
  const home = flairHomeDir();
  if (home === undefined || !isInside(dir, home)) return;
  const fd = io.open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    const held = fstatSync(fd);
    if (held.dev !== checked.dev || held.ino !== checked.ino) throw new Error("another directory took its place");
    if (held.uid !== process.getuid?.() || (held.mode & 0o022) !== 0o020) return;
    io.fchmod(fd, held.mode & 0o7757);
    const after = fstatSync(fd);
    if ((after.mode & 0o020) === 0) {
      console.warn(`Data directory ${escapeTerminalText(dir)} was group-writable; permissions tightened from ${modeWithSpecial(held.mode)} to ${modeWithSpecial(after.mode)}.`);
    }
  } finally {
    closeQuietly(io, fd);
  }
}

/** Print why a start left no record: `flair stop` and `flair restart` can refuse such a server. */
export function reportUnrecordedStart(publication: DaemonSidecarPublication): void {
  if (publication.published === false) {
    console.error(`⚠️  Flair could not write its process record of this server, so stop and restart can refuse it: ${publication.reason}`);
  }
}

function resolveOptions(options: PublishDaemonSidecarOptions): {
  io: DaemonSidecarIo;
  readStartTime: (pid: number) => number | null;
} {
  return {
    io: { ...defaultIo(), ...options.io },
    readStartTime: options.readStartTime ?? readProcessStartTimeMs,
  };
}

function publish(
  dataDir: string,
  pid: number,
  port: number,
  io: DaemonSidecarIo,
  readStartTime: (pid: number) => number | null,
  flairVersion: string,
): DaemonSidecarPublication {
  // The leaf is never a symlink: a symlinked data directory is refused, not
  // resolved. A symlinked PARENT is resolved by realpath below. The path is
  // normalized with resolve() first, so lstat, realpath and the publication
  // all see the same final component.
  if (dataDir.length === 0) {
    return refuse("data-dir", "no data directory was named — refusing to publish the daemon sidecar");
  }
  const inspectedPath = resolve(dataDir);
  let leaf: Stats;
  try {
    leaf = io.lstat(inspectedPath);
  } catch (err) {
    return refuse("data-dir", `data directory ${inspectedPath} could not be inspected (${failureReason(err)})`);
  }
  const linked = dataDirFault(inspectedPath, leaf, 0);
  if (linked !== null) return refuse("data-dir", linked);

  let canonical: string;
  try {
    canonical = io.realpath(inspectedPath);
  } catch (err) {
    return refuse("data-dir", `data directory ${inspectedPath} could not be resolved (${failureReason(err)})`);
  }

  let dirStat: Stats;
  try {
    dirStat = io.stat(canonical);
  } catch (err) {
    return refuse("data-dir", `data directory ${canonical} could not be read (${failureReason(err)})`);
  }
  if ((dirStat.mode & 0o022) === 0o020) {
    try {
      tightenOwnDataDir(io, canonical, dirStat);
      dirStat = io.stat(canonical);
    } catch (err) {
      return refuse("data-dir", `${dataDirFault(canonical, dirStat, 0o022)} (Flair could not change it: ${failureReason(err)})`);
    }
  }
  const fault = dataDirFault(canonical, dirStat, 0o022);
  if (fault !== null) return refuse("data-dir", fault);

  // Bind the record to the kernel's birth time for this pid; a caller-supplied
  // timestamp is never trusted and `Date.now()` is never a substitute.
  let startTimeMs: number | null;
  try {
    startTimeMs = readStartTime(pid);
  } catch {
    startTimeMs = null;
  }
  if (startTimeMs === null) {
    return refuse("birth", `could not read the start time of process ${pid}`);
  }

  const payload = JSON.stringify({ pid, startTimeMs, port, flairVersion }, null, 2) + "\n";
  const bytes = Buffer.from(payload, "utf-8");
  const tempPath = join(canonical, `${TEMP_PREFIX}${io.tempTag()}${TEMP_SUFFIX}`);

  let fd: number;
  try {
    fd = io.open(tempPath, TEMP_OPEN_FLAGS, SIDECAR_MODE);
  } catch (err) {
    // No fallback write, and the candidate (which this attempt did not create)
    // is left exactly as it was found.
    return refuse("temp-open", `could not create the sidecar temp ${tempPath} (${failureReason(err)})`);
  }

  try {
    writeAll(io, fd, bytes);
  } catch (err) {
    closeQuietly(io, fd);
    discardOwnedTemp(io, tempPath);
    return refuse("temp-write", `could not write the sidecar temp ${tempPath} (${failureReason(err)})`);
  }
  try {
    // O_CREAT's mode is masked by the umask; the fd's mode is set exactly.
    io.fchmod(fd, SIDECAR_MODE);
  } catch (err) {
    closeQuietly(io, fd);
    discardOwnedTemp(io, tempPath);
    return refuse("temp-write", `could not set the sidecar mode on ${tempPath} (${failureReason(err)})`);
  }
  try {
    io.fsync(fd);
  } catch (err) {
    closeQuietly(io, fd);
    discardOwnedTemp(io, tempPath);
    return refuse("temp-write", `could not flush the sidecar temp ${tempPath} (${failureReason(err)})`);
  }
  try {
    io.close(fd);
  } catch (err) {
    discardOwnedTemp(io, tempPath);
    return refuse("temp-write", `could not close the sidecar temp ${tempPath} (${failureReason(err)})`);
  }

  // Fresh read of hdb.pid, immediately before the commit. A missing, unreadable,
  // symlinked, non-regular or oversized pidfile, one that does not hold a decimal
  // pid from 1 to 2147483647, or one naming another pid cancels the rename.
  const pidfilePath = join(canonical, DAEMON_PIDFILE_NAME);
  let pidFd: number;
  try {
    pidFd = io.open(pidfilePath, PIDFILE_OPEN_FLAGS);
  } catch (err) {
    discardOwnedTemp(io, tempPath);
    return refuse("pidfile", `could not read ${pidfilePath} (${failureReason(err)})`);
  }
  let content: string;
  try {
    content = readBoundedRegularFile(pidFd, PIDFILE_MAX_BYTES, io);
  } catch (err) {
    closeQuietly(io, pidFd);
    discardOwnedTemp(io, tempPath);
    return refuse("pidfile", `could not read ${pidfilePath} (${failureReason(err)})`);
  }
  closeQuietly(io, pidFd);

  const named = parsePidFileValue(content.trim());
  if (named === null) {
    discardOwnedTemp(io, tempPath);
    return refuse("pidfile", `${pidfilePath} does not contain a valid pid`);
  }
  if (named !== pid) {
    discardOwnedTemp(io, tempPath);
    return refuse("pidfile", `${pidfilePath} names process ${named}, not ${pid}`);
  }

  // The rename is the commit.
  try {
    io.rename(tempPath, join(canonical, DAEMON_SIDECAR_FILENAME));
  } catch (err) {
    discardOwnedTemp(io, tempPath);
    return refuse("rename", `could not publish the daemon sidecar (${failureReason(err)})`);
  }

  return { published: true, pid, startTimeMs, port };
}

function closeQuietly(io: DaemonSidecarIo, fd: number): void {
  try {
    io.close(fd);
  } catch {
    // Already closed.
  }
}
