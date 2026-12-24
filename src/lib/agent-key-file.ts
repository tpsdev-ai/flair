/**
 * agent-key-file.ts — the shared agent private-key file helper for the five
 * provisioning paths (flair#3077 slice A): `flair agent add`, local
 * `flair init --agent/--agent-id`, remote `flair init --target ... --agent-id`,
 * `flair principal add`, and `flair import`. `flair agent rotate-key` (slice B)
 * stages and replaces through this helper; `flair mcp grant` creates its key
 * files through it (slice C).
 *
 * POSIX policy:
 *   - before any directory is created or any mode changed, each existing
 *     prefix below `/` of the caller's path before the keys directory is
 *     checked as written, one lstat per prefix, stopping at the first missing
 *     one; after the missing directories are created the whole written path is
 *     checked again, never normalizing `..`, so the kernel follows earlier links
 *     when it resolves a longer prefix. Each time the path is then walked
 *     component by component, following links, so `/` and every directory and
 *     link the system passes on the way are checked, those in a link's target
 *     included; a component missing in a link's target and a path with more
 *     than 32 links are refused. A symlink component must be owned by the
 *     current user or root; a directory component must be owned by the current user or root
 *     and must not be group- or world-writable unless it carries the sticky
 *     bit. An owned group- or world-writable ancestor inside a real
 *     (non-symlink) flair home is allowed here, and tightened by the
 *     resolved-path check, when it is on the resolved path and the path is
 *     written from the flair home without `..`, or reaches it only in the walk
 *     through a link. Another spelling can be refused, and a non-sticky one
 *     that a link or a `..` leads away from is refused. When flair's home is itself a
 *     symlink no resolved ancestor is tightened, and a non-sticky such ancestor
 *     reached through it is refused.
 *     The keys directory component itself must not be a symlink.
 *   - missing components are created with mode 0700 only after that check
 *     passes, and the keys directory is then resolved with realpath. Every
 *     ancestor below `/` of the resolved path must pass the existing
 *     owner-and-mode rule (including the flair-home tightening); the resolved
 *     keys directory must be owned by the current user and is set to 0700
 *     only when group or world permission bits are present.
 *   - when createAgentKeyFile publishes a new key, every later operation
 *     (temp create, write, fsync through the held descriptor, link, cleanup
 *     and the post-link check) uses the resolved path, never the caller's
 *     path. Rotation writes its backup and staged key in the resolved keys
 *     directory, replaces the key by rename and syncs that directory by path;
 *     it has no post-link check.
 *   - provisioning writes a new key to a unique temp file in the keys directory
 *     (O_CREAT|O_EXCL|O_NOFOLLOW, mode 0600), fsynced, then published with a
 *     hard link at the final path, so an occupied path is never overwritten.
 *     The checked keys directory is opened once and its device and inode are
 *     held: the key path's parent is compared with that descriptor after the
 *     link, and the sync uses the held descriptor.
 *   - an existing key is checked on the OPENED DESCRIPTOR: a regular file,
 *     owned by the current user, with no group/world bits. It is read and left
 *     untouched; a file with group or world bits is refused before its bytes
 *     are read.
 *
 * win32: mode bits do not establish owner-only there; the create path sets the
 * mode and the reuse path neither checks nor sets it.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { walkPathComponents } from "./path-walk.js";
import { defaultKeysDir } from "./key-dir.js";

/** A refusal is operator-facing: the caller prints the message and exits 1. */
export class AgentKeyFileRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentKeyFileRefusal";
  }
}

/** Internal signal: the key path's parent is no longer the held keys directory. */
class KeysDirChangedAfterWrite extends Error {
  constructor(
    readonly keysDir: string,
    readonly firstRemoval: boolean,
  ) {
    super(`keys directory ${keysDir} changed after the key was written`);
  }
}

/** Test hooks; production leaves these unset. */
export interface AgentKeyFileTestHooks {
  /** Runs with the created key's descriptor before the first byte is written. */
  beforeFirstWrite?: (fd: number) => void;
  /** Replaces the seed write and returns the byte count a real write would. */
  writeSeedFile?: (fd: number, bytes: Buffer) => number;
  /** Runs before the keys directory is created, to stand in for another process. */
  beforeKeysDirCreate?: (dir: string) => void;
  /** Runs after the keys directory is created, before anything else touches it. */
  afterKeysDirCreate?: (dir: string) => void;
  /** Runs right after the keys directory is created, before the written path is checked again. */
  afterCreate?: (keysDir: string) => void;
  /** Runs right after the keys directory is resolved, before its ancestors are checked. */
  afterResolve?: (resolved: string) => void;
  /** Runs after the keys directory is checked and before it is opened and held. */
  beforeKeysDirOpen?: (dir: string) => void;
  /** Runs after an ancestor is checked and before it is opened to be tightened. */
  beforeAncestorTighten?: (dir: string) => void;
  /** Runs on the opened ancestor after its identity check and before its mode change. */
  afterAncestorHeld?: (dir: string) => void;
  /**
   * Reports a component's owner for the written-path check; resolved ancestors
   * use the lstat owner directly. Tests use it to stand in for an owner they
   * cannot create.
   */
  componentOwner?: (path: string, st: Stats) => number | undefined;
  /** Runs after the keys directory is checked and held, before the key is written. */
  afterKeysDirCheck?: (dir: string) => void;
  /** Runs with the opened key descriptor immediately before its bytes are read. */
  beforeKeyRead?: (fd: number) => void;
  /** Runs after the temp key is complete and before it is linked into place. */
  beforePublish?: (tempPath: string, finalPath: string) => void;
  /** Runs with the final path immediately after the hard link is made. */
  afterPublish?: (finalPath: string) => void;
  syncKeysDir?: (fd: number) => void;
}

let testHooks: AgentKeyFileTestHooks | undefined;

export function setAgentKeyFileTestHooks(hooks: AgentKeyFileTestHooks | undefined): void {
  testHooks = hooks;
}

/**
 * Device + inode of a key file, recorded from the temp file's own descriptor
 * before it is published. Cleanup removes a path only if, when checked, it
 * still names the file this grant created; a path swapped between that check
 * and the unlink can still be removed, which a POSIX unlink by name cannot
 * prevent. On POSIX the keys directory has no group or world permissions: a new
 * directory requests 0700, and an existing narrower one keeps its mode.
 */
export interface KeyFileIdentity {
  dev: number;
  ino: number;
}

export interface AgentKeysDirHandle {
  path: string;
  /** Descriptor held on the checked keys directory. */
  fd: number;
  dev: number;
  ino: number;
}

export interface AgentKeyFileContents {
  /** The raw bytes stored in (or read from) the key file. */
  bytes: Uint8Array;
  /** True when this call created the file. */
  created: boolean;
}

export interface AgentKeyForRotation {
  /** The raw bytes of the key being replaced. */
  bytes: Uint8Array;
  /** True when the key had group or world permission bits. */
  widerThanOwnerOnly: boolean;
}

const WIN32 = process.platform === "win32";
const NOFOLLOW = WIN32 ? 0 : constants.O_NOFOLLOW;
const O_NONBLOCK = WIN32 ? 0 : constants.O_NONBLOCK;

function errnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" ? code : undefined;
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function modeText(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

/**
 * Refuse a symlink, a non-directory or another owner; tighten an owned
 * directory with group or world bits. Shared by an existing directory and one
 * this call just created, so neither is trusted on the strength of its path.
 */
function checkAgentKeysDir(keysDir: string): Stats {
  const st = lstatSync(keysDir);
  if (st.isSymbolicLink()) {
    throw new AgentKeyFileRefusal(
      `keys directory ${keysDir} is a symlink; replace it with a real directory you own (mode 700)`,
    );
  }
  if (!st.isDirectory()) {
    throw new AgentKeyFileRefusal(
      `keys directory ${keysDir} is not a directory; move it aside and run again so flair can create a directory (mode 700)`,
    );
  }
  const uid = currentUid();
  const owner = componentOwner(keysDir, st);
  if (uid !== undefined && owner !== uid) {
    throw new AgentKeyFileRefusal(
      `keys directory ${keysDir} is not owned by the current user; move it aside and run again so flair can create a directory (mode 700)`,
    );
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(keysDir, 0o700);
    console.log(`Keys directory ${keysDir} was accessible to other users; permissions tightened to 0700.`);
  }
  return st;
}

function modeWithSpecial(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

/** The owner reported for a component; tests can stand in for another owner. */
function componentOwner(path: string, st: Stats): number {
  return testHooks?.componentOwner?.(path, st) ?? st.uid;
}

/**
 * Prefix strings of `path` from its first component below `/` through the
 * component before its last one, as written: `..` is kept and no component is
 * resolved explicitly. The kernel follows earlier links when it resolves a
 * longer prefix, so a prefix ending in `..` reports the directory the link
 * actually reaches.
 */
function writtenPrefixesBeforeLast(path: string): string[] {
  const written = path.startsWith(sep) ? path : process.cwd() + sep + path;
  const parts = written.split(sep).filter((part) => part.length > 0);
  const prefixes: string[] = [];
  let current: string = sep;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = current === sep ? sep + parts[i] : current + sep + parts[i];
    prefixes.push(current);
  }
  return prefixes;
}

/** Refuse a component another user can change. */
function unsafeAncestorRefusal(keysDir: string, ancestor: string, st: Stats, owner = st.uid): AgentKeyFileRefusal {
  return new AgentKeyFileRefusal(
    `keys directory ${keysDir} has ancestor ${ancestor} owned by uid ${owner} with mode ${modeWithSpecial(st.mode)}; ` +
      `another user can change that ancestor, so the keys directory cannot be trusted. ` +
      `Move the keys directory, or make ${ancestor} owned by root or the current user and not group- or world-writable ` +
      `(or set its sticky bit), then retry`,
  );
}

/** Refuse a link another user owns. */
function foreignLinkRefusal(keysDir: string, link: string, owner: number): AgentKeyFileRefusal {
  return new AgentKeyFileRefusal(
    `keys directory ${keysDir} has symbolic-link component ${link} owned by uid ${owner}, ` +
      `which is neither root nor the current user. Replace that link with a directory owned by root or the current user, then retry`,
  );
}

/** The flair home path as written; the written-path check defers tightening of an owned directory at or below it to the resolved-path check. */
function writtenFlairHome(): string {
  return dirname(defaultKeysDir());
}

/** True when a written prefix is the flair home or below it. A prefix with a `..` segment is never inside. */
function insideWrittenFlairHome(prefix: string): boolean {
  if (prefix.split(sep).includes("..")) return false;
  const home = writtenFlairHome();
  return prefix === home || prefix.startsWith(home + sep);
}

/**
 * Real path of flair's home (`~/.flair`), read once per resolved-ancestor
 * walk; none when it is absent, a symlink or not a directory, so no resolved
 * ancestor is tightened.
 */
function flairHomeDir(): string | undefined {
  const home = writtenFlairHome();
  let st: Stats;
  try {
    st = lstatSync(home);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  return realpathSync(home);
}

/** True when `path` is `dir` or below it. Both are real paths. */
function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep);
}

/**
 * Tighten one checked ancestor. The descriptor is opened no-follow and its
 * device and inode must still match the entry that was checked, so a swap
 * made while the check runs cannot redirect the mode change.
 */
function tightenAncestor(ancestor: string, checked: Stats): void {
  testHooks?.beforeAncestorTighten?.(ancestor);
  let fd: number;
  try {
    fd = openSync(ancestor, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new AgentKeyFileRefusal(
        `keys directory ancestor ${ancestor} changed while it was being checked; retry once the directory is stable`,
      );
    }
    throw error;
  }
  try {
    const held = fstatSync(fd);
    if (!held.isDirectory() || held.dev !== checked.dev || held.ino !== checked.ino) {
      throw new AgentKeyFileRefusal(
        `keys directory ancestor ${ancestor} changed while it was being checked; retry once the directory is stable`,
      );
    }
    testHooks?.afterAncestorHeld?.(ancestor);
    const oldMode = held.mode & 0o7777;
    const newMode = oldMode & ~0o022;
    fchmodSync(fd, newMode);
    console.log(
      `Directory ${ancestor} in the flair home was accessible to other users; permissions tightened from ${modeWithSpecial(oldMode)} to ${modeWithSpecial(newMode)}.`,
    );
  } finally {
    closeSync(fd);
  }
}

/** Refuse an unsafe resolved ancestor, or tighten an owned one in the flair home. */
function checkAncestorOrTighten(
  keysDir: string,
  ancestor: string,
  st: Stats,
  uid: number | undefined,
  home: string | undefined,
): void {
  const otherWritable = (st.mode & 0o022) !== 0;
  const sticky = (st.mode & 0o1000) !== 0;
  const foreignOwner = uid !== undefined && st.uid !== 0 && st.uid !== uid;
  if (foreignOwner) {
    throw unsafeAncestorRefusal(keysDir, ancestor, st);
  }
  if (otherWritable) {
    if (uid !== undefined && st.uid === uid && home !== undefined && isInside(ancestor, home)) {
      tightenAncestor(ancestor, st);
    } else if (!sticky) {
      throw unsafeAncestorRefusal(keysDir, ancestor, st);
    }
  }
}

/** Refuse a keys directory component that is a symlink, trailing slash included. */
function assertKeysDirNotSymlink(keysDir: string): void {
  const final = keysDir.replace(/\/+$/, "") || sep;
  let st: Stats;
  try {
    st = lstatSync(final);
  } catch (error) {
    // Too many links on the way (ELOOP): the walk or the caller's next lookup reports it.
    if (["ENOENT", "ELOOP"].includes(errnoCode(error) ?? "")) return;
    throw error;
  }
  if (st.isSymbolicLink()) {
    throw new AgentKeyFileRefusal(
      `keys directory ${keysDir} is a symlink; replace it with a real directory you own (mode 700)`,
    );
  }
}

/**
 * Walk the path to the keys directory, following links, and check every link
 * and directory the system passes on the way, `/` and the ones in a link's
 * target included. The keys directory itself is left to checkAgentKeysDir. A
 * component missing on the path as written passes: the caller creates it and
 * checks the path again. One missing in a link's target is refused.
 */
function checkKeysPathWalk(keysDir: string, uid: number): void {
  const home = flairHomeDir();
  // Owned directories in the real flair home that others can write to: the
  // resolved-path check tightens those on the resolved path, and only those.
  const loose: Array<{ path: string; st: Stats; owner: number }> = [];
  let reached: string = sep;
  for (const step of walkPathComponents(keysDir)) {
    if (step.kind === "directory") {
      const st = lstatSync(step.path);
      const owner = componentOwner(step.path, st);
      const othersCanWrite = (st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0;
      const inFlairHome = owner === uid && home !== undefined && isInside(step.path, home);
      if ((owner !== 0 && owner !== uid) || (othersCanWrite && !inFlairHome)) {
        throw unsafeAncestorRefusal(keysDir, step.path, st, owner);
      }
      if (othersCanWrite) loose.push({ path: step.path, st, owner });
    } else if (step.kind === "link") {
      const owner = componentOwner(step.path, step.st);
      if (owner !== 0 && owner !== uid) throw foreignLinkRefusal(keysDir, step.path, owner);
    } else if (step.kind === "missing" && step.inLinkTarget) {
      throw new AgentKeyFileRefusal(
        `keys directory ${keysDir}: symlink ${step.link} leads to ${step.path}, which does not exist; ` +
          "create that directory or correct the link, then retry",
      );
    } else if (step.kind === "too-many-links") {
      throw new AgentKeyFileRefusal(
        `keys directory ${keysDir} passes more than ${step.limit} symlinks; correct the link ${step.path}, then retry`,
      );
    } else {
      reached = step.path; // the end of the path, or its first component that does not exist yet
    }
  }
  // The path left it through a link (or a `..`): nothing would tighten it, and another user could replace that link.
  const left = loose.find((dir) => !isInside(reached, dir.path));
  if (left) throw unsafeAncestorRefusal(keysDir, left.path, left.st, left.owner);
}

/**
 * Step 1: check each prefix of the caller's path as written, before any
 * directory is created or any mode changed. The keys directory component must
 * not be a symlink, including when the caller wrote it with a trailing slash.
 * Then check the same path component by component, following links, so the
 * hops inside a link's target are checked as well.
 */
function checkWrittenKeysPath(keysDir: string, uid: number): void {
  for (const prefix of writtenPrefixesBeforeLast(keysDir)) {
    let st: Stats;
    try {
      st = lstatSync(prefix);
    } catch (error) {
      // The walk below reports a missing component and a path with too many links.
      if (["ENOENT", "ELOOP"].includes(errnoCode(error) ?? "")) break;
      throw error;
    }
    if (st.isSymbolicLink()) {
      const owner = componentOwner(prefix, st);
      if (owner !== 0 && owner !== uid) {
        throw foreignLinkRefusal(keysDir, prefix, owner);
      }
      continue;
    }
    if (!st.isDirectory()) return; // not a directory: creating or resolving the path fails on it
    const owner = componentOwner(prefix, st);
    if (owner !== 0 && owner !== uid) {
      throw unsafeAncestorRefusal(keysDir, prefix, st, owner);
    }
    const otherWritable = (st.mode & 0o022) !== 0;
    const sticky = (st.mode & 0o1000) !== 0;
    // An owned ancestor inside a real (non-symlink) flair home, written from
    // that home without `..`, is tightened by the resolved-path check (through
    // a symlinked home a non-sticky one is refused); every
    // other directory must be owned by root or the current user
    // and not group- or world-writable unless it carries the sticky bit,
    // where other users can still add entries.
    if (otherWritable && !sticky && !(owner === uid && insideWrittenFlairHome(prefix))) {
      throw unsafeAncestorRefusal(keysDir, prefix, st, owner);
    }
  }
  assertKeysDirNotSymlink(keysDir);
  checkKeysPathWalk(keysDir, uid);
}

/**
 * Step 3: check every ancestor of the resolved path below `/`. realpath
 * returned a path without symlinks; an ancestor that is no longer a directory
 * when inspected is refused as changed. Each ancestor then goes through
 * checkAncestorOrTighten: one owned by neither root nor the current user is
 * refused; a group- or world-writable one owned by the current user at or
 * below a real flair home is tightened; any other group- or world-writable
 * one is refused unless it carries the sticky bit.
 */
function checkResolvedAncestors(keysDir: string, resolved: string, uid: number): void {
  const home = flairHomeDir();
  const parts = resolved.split(sep).filter((part) => part.length > 0);
  let current: string = sep;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = current === sep ? sep + parts[i] : current + sep + parts[i];
    const st = lstatSync(current);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AgentKeyFileRefusal(
        `keys directory ${keysDir}: ancestor ${current} changed after it was resolved; retry`,
      );
    }
    checkAncestorOrTighten(keysDir, current, st, uid, home);
  }
}

interface ResolvedKeysDir {
  /** Resolved path every later operation uses. */
  path: string;
  /** The resolved directory as checked. */
  checked: Stats;
}

/**
 * Check the caller's path as written, resolve the keys directory, check the
 * resolved ancestors and the directory itself, and return the resolved path.
 */
function resolveAgentKeysDir(keysDir: string): ResolvedKeysDir {
  if (WIN32) return { path: keysDir, checked: lstatSync(keysDir) };
  const uid = currentUid();
  if (uid === undefined) {
    assertKeysDirNotSymlink(keysDir);
    const path = realpathSync.native(keysDir);
    return { path, checked: checkAgentKeysDir(path) };
  }
  checkWrittenKeysPath(keysDir, uid);
  const path = realpathSync.native(keysDir);
  testHooks?.afterResolve?.(path);
  checkResolvedAncestors(keysDir, path, uid);
  const checked = checkAgentKeysDir(path);
  return { path, checked };
}

/**
 * On POSIX, resolve and check the keys directory, then open it once, holding
 * the descriptor for the write. The held descriptor's device and inode must
 * match the directory that was checked; a different directory at that path
 * when it is opened is refused (its device and inode do not match the checked
 * directory).
 */
function openCheckedAgentKeysDir(keysDir: string): AgentKeysDirHandle {
  return openResolvedAgentKeysDir(keysDir, resolveAgentKeysDir(keysDir));
}

/** Open a keys directory that was already resolved and checked. */
function openResolvedAgentKeysDir(keysDir: string, resolved: ResolvedKeysDir): AgentKeysDirHandle {
  testHooks?.beforeKeysDirOpen?.(resolved.path);
  let fd: number;
  try {
    fd = openSync(resolved.path, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW);
  } catch (error) {
    if (errnoCode(error) === "ELOOP") {
      throw new AgentKeyFileRefusal(
        `keys directory ${keysDir} is a symlink; replace it with a real directory you own (mode 700)`,
      );
    }
    throw error;
  }
  try {
    const held = fstatSync(fd);
    if (!held.isDirectory() || held.dev !== resolved.checked.dev || held.ino !== resolved.checked.ino) {
      throw new AgentKeyFileRefusal(
        `keys directory ${keysDir} changed while it was being checked; retry the command once the directory is stable`,
      );
    }
    return { path: resolved.path, fd, dev: held.dev, ino: held.ino };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * On POSIX, refuse when the key path's parent is no longer the keys directory
 * whose descriptor was held. Called after the key is linked into place.
 */
function assertKeyPathStillBound(
  handle: AgentKeysDirHandle,
  privateKeyPath: string,
  identity: KeyFileIdentity,
): void {
  const parent = dirname(privateKeyPath);
  let matches = false;
  try {
    const st = lstatSync(parent);
    matches = st.isDirectory() && st.dev === handle.dev && st.ino === handle.ino;
  } catch {
    matches = false;
  }
  if (!matches) {
    // Signal the caller, which reconciles this removal with its own retry and
    // reports only the final outcome.
    throw new KeysDirChangedAfterWrite(handle.path, removePublishedKey(privateKeyPath, identity));
  }
}

/**
 * Remove a published key path when it still names the file this call wrote.
 * The identity check is best effort: a replacement made between the check and
 * the unlink can be removed.
 */
function removePublishedKey(privateKeyPath: string, identity: KeyFileIdentity): boolean {
  try {
    const st = lstatSync(privateKeyPath);
    if (st.isFile() && st.dev === identity.dev && st.ino === identity.ino) {
      unlinkSync(privateKeyPath);
      return true;
    }
    return false;
  } catch {
    /* best effort: the path may already be gone or replaced */
    return false;
  }
}

/**
 * On POSIX, check the caller's path as written, request mode 0700 for a
 * missing `keysDir` (the umask may make it narrower), check the written path
 * again after creation, resolve the keys directory, check the resolved
 * ancestors and the directory itself, and sync the created directory's
 * parent. The keys-directory check sets an owned directory to 0700 only when
 * group or world permission bits are present. A symlink, a non-directory or
 * another owner is refused. A retry with `keysDir` already present repeats
 * the parent sync. On Windows the directory is created and returned
 * unchecked.
 */
export function ensureAgentKeysDir(keysDir: string): void {
  prepareAgentKeysDir(keysDir, "create");
}

function prepareAgentKeysDir(keysDir: string, mode: "create" | "existing"): boolean {
  if (WIN32) {
    if (mode === "existing") return !!lstatSync(keysDir, { throwIfNoEntry: false });
    mkdirSync(keysDir, { recursive: true });
    return true;
  }

  const uid = currentUid();
  if (uid !== undefined) checkWrittenKeysPath(keysDir, uid);
  else assertKeysDirNotSymlink(keysDir);

  let missing = false;
  try {
    lstatSync(keysDir);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
    missing = true;
  }

  if (missing) {
    if (mode === "existing") return false;
    // The directory is owner-only from creation: the umask can only narrow the
    // mode, never widen it past 0700. No later chmod is involved.
    testHooks?.beforeKeysDirCreate?.(keysDir);
    const firstCreated = mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    testHooks?.afterKeysDirCreate?.(keysDir);
    testHooks?.afterCreate?.(keysDir);
    // The recursive mkdir may have created components the pre-creation check
    // never saw; check the written path again now that every component exists,
    // and before the keys-directory check can change any mode.
    if (uid !== undefined) checkWrittenKeysPath(keysDir, uid);
    const resolved = realpathSync.native(keysDir);
    testHooks?.afterResolve?.(resolved);
    if (uid !== undefined) checkResolvedAncestors(keysDir, resolved, uid);
    checkAgentKeysDir(resolved);
    if (firstCreated !== undefined) {
      const firstCreatedReal = realpathSync.native(firstCreated);
      for (let created = keysDir; ; created = dirname(created)) {
        if (created === dirname(created)) break;
        if ([".", ".."].includes(basename(created))) continue;
        syncKeysParent(created, `new keys directory ${keysDir}`);
        if (realpathSync.native(created) === firstCreatedReal) break;
      }
    } else {
      // Another process created the directory between the check and this
      // mkdir; its entry in its parent still needs the same sync.
      syncKeysParent(resolved, `keys directory ${keysDir}`);
    }
    return true;
  }

  const resolved = realpathSync.native(keysDir);
  testHooks?.afterResolve?.(resolved);
  if (uid !== undefined) checkResolvedAncestors(keysDir, resolved, uid);
  checkAgentKeysDir(resolved);
  // A retry repeats the sync of the keys directory's own entry in its parent.
  // Upper levels a recursive first run created are synced only by that first run.
  syncKeysParent(resolved, `keys directory ${keysDir}`);
  return true;
}

/**
 * On POSIX, sync the parent of a directory entry so the entry survives a
 * crash; a failure refuses with `subject` named as unconfirmed durable.
 */
function syncKeysParent(created: string, subject: string): void {
  let parent = dirname(created);
  try {
    parent = realpathSync.native(parent);
    syncAgentKeysDir(parent);
  } catch (error) {
    throw new AgentKeyFileRefusal(
      `flair could not sync parent directory ${parent} (${error instanceof Error ? error.message : String(error)}); ` +
        `${subject} is not confirmed durable; check the directory and filesystem, then retry`,
    );
  }
}

/**
 * Read an existing key, or return null when the path does not exist. On POSIX,
 * check the opened descriptor and refuse symlinks. Windows reads by path.
 */
export function readExistingAgentKey(privateKeyPath: string): Uint8Array | null {
  if (WIN32) {
    try {
      return new Uint8Array(readFileSync(privateKeyPath));
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  // O_NOFOLLOW covers the last component; lstat gives the clearer refusal for
  // a link that was already there when the command started.
  try {
    if (lstatSync(privateKeyPath).isSymbolicLink()) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is a symlink; remove it and run again so flair can create a new owner-only key`,
      );
    }
  } catch (error) {
    if (error instanceof AgentKeyFileRefusal) throw error;
    if (errnoCode(error) !== "ENOENT") throw error;
    return null;
  }

  let fd: number;
  try {
    fd = openSync(privateKeyPath, constants.O_RDONLY | NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (errnoCode(error) === "ELOOP") {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is a symlink; remove it and run again so flair can create a new owner-only key`,
      );
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is not a regular file; remove it and run again so flair can create a new owner-only key`,
      );
    }
    const uid = currentUid();
    if (uid !== undefined && st.uid !== uid) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is owned by another user; move it aside and run again so flair can create a new owner-only key`,
      );
    }
    if ((st.mode & 0o077) !== 0) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is accessible to other users (mode ${modeText(st.mode)}); ` +
          `run chmod 600 ${privateKeyPath} to make it owner-only`,
      );
    }
    testHooks?.beforeKeyRead?.(fd);
    return new Uint8Array(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/**
 * On POSIX, read through a no-follow descriptor and refuse symlinks,
 * non-regular files and foreign owners; Windows reads by path.
 * A wide POSIX mode is reported; successful rotation replaces the file.
 */
export function readAgentKeyForRotation(privateKeyPath: string): AgentKeyForRotation | null {
  if (WIN32) {
    try {
      return { bytes: new Uint8Array(readFileSync(privateKeyPath)), widerThanOwnerOnly: false };
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  let fd: number;
  try {
    fd = openSync(privateKeyPath, constants.O_RDONLY | NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    if (errnoCode(error) === "ELOOP") {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is a symlink; replace it with a real key file you own and run again`,
      );
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is not a regular file; replace it with a real key file you own and run again`,
      );
    }
    const uid = currentUid();
    if (uid !== undefined && st.uid !== uid) {
      throw new AgentKeyFileRefusal(
        `key file ${privateKeyPath} is owned by another user; move it aside and run again so flair can create a new owner-only key`,
      );
    }
    testHooks?.beforeKeyRead?.(fd);
    return { bytes: new Uint8Array(readFileSync(fd)), widerThanOwnerOnly: (st.mode & 0o077) !== 0 };
  } finally {
    closeSync(fd);
  }
}

/**
 * Write `data` to a unique temp file in `privateKeyPath`'s directory, at 0600
 * from creation and fsynced, and return the temp path. The temp file is this
 * call's to hand on: the caller publishes or removes it.
 */
function writeAgentKeyTemp(
  privateKeyPath: string,
  bytes: Buffer,
  onCreated?: (path: string, identity: KeyFileIdentity) => void,
): { path: string; identity: KeyFileIdentity } {
  const tempPrefix = `.${basename(privateKeyPath)}.tmp-`;
  const maxTempAttempts = 5;
  let fd: number | undefined;
  let tempPath = "";
  let tempCreated = false;
  let attempt = 0;
  while (fd === undefined) {
    attempt += 1;
    const candidate = join(dirname(privateKeyPath), `${tempPrefix}${randomBytes(8).toString("hex")}`);
    try {
      fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
      tempPath = candidate;
      tempCreated = true;
    } catch (error) {
      if (errnoCode(error) === "EEXIST" && attempt < maxTempAttempts) continue;
      throw error;
    }
  }
  try {
    const created = fstatSync(fd);
    const identity = { dev: created.dev, ino: created.ino };
    onCreated?.(tempPath, identity);
    // The open mode is narrowed by the umask; set it exactly, still before the
    // first byte, so the protection is the mode the file is created with.
    fchmodSync(fd, 0o600);
    testHooks?.beforeFirstWrite?.(fd);
    const writer = testHooks?.writeSeedFile ?? ((target: number, value: Buffer) => writeSync(target, value));
    let offset = 0;
    while (offset < bytes.length) {
      const written = writer(fd, bytes.subarray(offset));
      if (written <= 0) {
        throw new Error(
          `short write to key file ${privateKeyPath}: wrote ${written} bytes with ${bytes.length - offset} left`,
        );
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return { path: tempPath, identity };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already failing */
      }
    }
    if (tempCreated) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* best effort: remove only the temp file this call created */
      }
    }
    throw error;
  }
}

/**
 * Create a new key file at 0600 from the first byte, refusing to replace an
 * existing path. The bytes go to a unique temp file in the same directory and
 * are published with a hard link, so an occupied path is never overwritten.
 * A temp name that is already taken is retried with a new random suffix; the
 * occupying entry is left untouched. On failure the temp file this call
 * created is removed, best effort.
 */
export function createAgentKeyFile(
  privateKeyPath: string,
  data: string | Uint8Array,
  onCreated?: (path: string, identity: KeyFileIdentity) => void,
): void {
  const callerKeysDir = dirname(privateKeyPath);
  const resolved = WIN32 ? undefined : resolveAgentKeysDir(callerKeysDir);
  const keyPath = resolved ? join(resolved.path, basename(privateKeyPath)) : privateKeyPath;
  const handle = resolved ? openResolvedAgentKeysDir(callerKeysDir, resolved) : undefined;
  let temp: { path: string; identity: KeyFileIdentity };
  try {
    testHooks?.afterKeysDirCheck?.(keyPath);
    temp = writeAgentKeyTemp(keyPath, Buffer.from(data), onCreated);
  } catch (error) {
    if (handle) closeSync(handle.fd);
    throw error;
  }
  let linked = false;
  try {
    testHooks?.beforePublish?.(temp.path, keyPath);
    // linkSync fails with EEXIST when the final path appears before publication.
    linkSync(temp.path, keyPath);
    linked = true;
    testHooks?.afterPublish?.(keyPath);
    if (handle) assertKeyPathStillBound(handle, keyPath, temp.identity);
    // The hard link initially publishes the temp file's inode at the final
    // path; the identity recorded from the temp descriptor stays that inode
    // even if the path is replaced later. Never re-derive it from the path.
    onCreated?.(keyPath, temp.identity);
  } catch (error) {
    let removed = false;
    if (linked) removed = removePublishedKey(keyPath, temp.identity);
    try {
      unlinkSync(temp.path);
    } catch {
      /* best effort: remove only the temp file this call created */
    }
    if (handle) closeSync(handle.fd);
    if (error instanceof KeysDirChangedAfterWrite) {
      // Report the final cleanup state, after the retry above.
      const finalRemoved = error.firstRemoval || removed;
      throw new AgentKeyFileRefusal(
        `keys directory ${error.keysDir} changed after the key was written; ` +
          `cleanup ${finalRemoved ? "unlinked" : "did not unlink"} ${privateKeyPath}. ` +
          `Retry once the directory is stable`,
      );
    }
    throw error;
  }
  try {
    unlinkSync(temp.path);
  } catch {
    /* the published key is complete; a leftover temp file is mode 0600 */
  }
  if (handle) {
    try {
      // The held descriptor is the directory that passed the check: sync it,
      // never a fresh open of the path.
      (testHooks?.syncKeysDir ?? fsyncSync)(handle.fd);
    } catch (error) {
      closeSync(handle.fd);
      const removed = removePublishedKey(keyPath, temp.identity);
      throw new AgentKeyFileRefusal(
        `flair could not sync keys directory ${callerKeysDir} (${error instanceof Error ? error.message : String(error)}); ` +
          `cleanup ${removed ? "unlinked" : "did not unlink"} ${privateKeyPath}; check the directory and filesystem, then retry`,
      );
    }
    closeSync(handle.fd);
  } else {
    // Windows: no directory is held, and syncAgentKeysDir returns without syncing
    // (Windows cannot open a directory for fsync).
    try {
      syncAgentKeysDir(callerKeysDir);
    } catch (error) {
      throw new AgentKeyFileRefusal(
        `flair could not sync keys directory ${callerKeysDir} (${error instanceof Error ? error.message : String(error)}); ` +
          `published key ${privateKeyPath} is not confirmed durable; check the directory and filesystem, then retry`,
      );
    }
  }
}

export function createAgentKeyBackup(privateKeyPath: string, data: Uint8Array): void {
  const bytes = Buffer.from(data);
  const backupPath = WIN32
    ? privateKeyPath
    : join(resolveAgentKeysDir(dirname(privateKeyPath)).path, basename(privateKeyPath));
  // Exclusive creation preserves occupied backups without requiring hard links.
  const fd = openSync(backupPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    testHooks?.beforeFirstWrite?.(fd);
    const writer = testHooks?.writeSeedFile ?? ((target: number, value: Buffer) => writeSync(target, value));
    let offset = 0;
    while (offset < bytes.length) {
      const written = writer(fd, bytes.subarray(offset));
      if (written <= 0) throw new Error(`short write to backup ${privateKeyPath}`);
      offset += written;
    }
    fsyncSync(fd);
    const reread = Buffer.alloc(bytes.length);
    offset = 0;
    while (offset < reread.length) {
      const count = readSync(fd, reread, offset, reread.length - offset, offset);
      if (count === 0) throw new Error(`short read from backup ${privateKeyPath}`);
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length || !reread.equals(bytes)) {
      throw new Error(`backup ${privateKeyPath} does not match the current key`);
    }
  } catch (error) {
    try { unlinkSync(backupPath); } catch { /* best effort */ }
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** UTC filename stamp without colons or periods; sorts by time. */
export function rotationBackupStamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function isAgentKeyRotationBackup(name: string, privateKeyName: string): boolean {
  const prefix = `${privateKeyName}.bak.`;
  if (!name.startsWith(prefix)) return false;
  const stamp = name.slice(prefix.length);
  const [date, time] = stamp.split("T");
  if (!time) return false;
  const parsed = new Date(`${date}T${time.slice(0, 8).replace(/-/g, ":")}.${time.slice(9)}`);
  return Number.isFinite(parsed.getTime()) && rotationBackupStamp(parsed) === stamp;
}

function syncAgentKeysDir(directory: string): void {
  // Windows cannot open directories for fsync.
  if (WIN32) return;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW);
  try {
    (testHooks?.syncKeysDir ?? fsyncSync)(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write `data` to a unique 0600 temp file beside `privateKeyPath` and leave it
 * staged. A failure sends nothing and attempts to remove only the temp file
 * this call created (best effort).
 */
export function stageAgentKeyFile(privateKeyPath: string, data: string | Uint8Array): string {
  const keyPath = WIN32
    ? privateKeyPath
    : join(resolveAgentKeysDir(dirname(privateKeyPath)).path, basename(privateKeyPath));
  const tempPath = writeAgentKeyTemp(keyPath, Buffer.from(data)).path;
  let directory = dirname(keyPath);
  let kind = "keys";
  try {
    // On POSIX, sync the staged entry and its directory's parent before Flair
    // can accept the new public key, including retries after a failed parent sync.
    syncAgentKeysDir(directory);
    if (!WIN32) {
      kind = "parent";
      directory = dirname(directory);
      directory = realpathSync(directory);
      syncAgentKeysDir(directory);
    }
    return tempPath;
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* best effort */ }
    throw new AgentKeyFileRefusal(
      `flair could not sync ${kind} directory ${directory} (${error instanceof Error ? error.message : String(error)}); check the directory and filesystem, then retry rotation`,
    );
  }
}

/**
 * Rename a staged temp file over `privateKeyPath`. A failed rename leaves the
 * staged file in place so the caller can report its path.
 */
export function replaceAgentKeyFile(privateKeyPath: string, stagedPath: string): void {
  const keyPath = WIN32
    ? privateKeyPath
    : join(resolveAgentKeysDir(dirname(privateKeyPath)).path, basename(privateKeyPath));
  testHooks?.beforePublish?.(stagedPath, keyPath);
  renameSync(stagedPath, keyPath);
  try {
    syncAgentKeysDir(dirname(keyPath));
  } catch (error) {
    console.error(`Warning: flair could not sync keys directory ${dirname(keyPath)} (${error instanceof Error ? error.message : String(error)}); the new private key is in place at ${privateKeyPath}.`);
  }
}

function checkedAgentKey(privateKeyPath: string) {
  const keyPath = WIN32
    ? privateKeyPath
    : join(resolveAgentKeysDir(dirname(privateKeyPath)).path, basename(privateKeyPath));
  const existing = readExistingAgentKey(keyPath);
  if (existing) syncReusedAgentKeyDir(keyPath);
  return { keyPath, existing };
}

export function readAgentKeyForReuse(keysDir: string, privateKeyPath: string): Uint8Array | null {
  if (!prepareAgentKeysDir(keysDir, "existing")) return null;
  return checkedAgentKey(privateKeyPath).existing;
}

/**
 * Reuse the key at `privateKeyPath` when it exists, otherwise write the bytes
 * `create` returns. An occupied path wins over `create` (an export that
 * carries another key does not replace one already on disk). On POSIX a
 * reused key's directory is synced before the key is returned, so a retry
 * after a failed sync confirms the entry durable; a failure refuses and
 * leaves the key in place. Windows cannot sync a directory. On POSIX the
 * written-path and resolved-ancestor checks run before an existing key is read.
 */
export function readOrCreateAgentKey(
  privateKeyPath: string,
  create: () => string | Uint8Array,
): AgentKeyFileContents {
  const { keyPath, existing } = checkedAgentKey(privateKeyPath);
  if (existing) return { bytes: existing, created: false };

  const data = create();
  try {
    createAgentKeyFile(keyPath, data);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      const raced = readExistingAgentKey(keyPath);
      if (raced) {
        syncReusedAgentKeyDir(keyPath);
        return { bytes: raced, created: false };
      }
    }
    throw error;
  }
  return { bytes: new Uint8Array(Buffer.from(data)), created: true };
}

/**
 * On POSIX, sync the directory of a key this call did not write, before it is
 * returned to a caller that registers it; a failure refuses and leaves the key
 * in place. Windows cannot sync a directory.
 */
function syncReusedAgentKeyDir(privateKeyPath: string): void {
  if (WIN32) return;
  const keysDir = dirname(privateKeyPath);
  const handle = openCheckedAgentKeysDir(keysDir);
  try {
    (testHooks?.syncKeysDir ?? fsyncSync)(handle.fd);
  } catch (error) {
    throw new AgentKeyFileRefusal(
      `flair could not sync keys directory ${keysDir} (${error instanceof Error ? error.message : String(error)}); ` +
        `existing key ${privateKeyPath} is not confirmed durable; check the directory and filesystem, then retry`,
    );
  } finally {
    closeSync(handle.fd);
  }
}
