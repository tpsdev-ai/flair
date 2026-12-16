import { Command } from "commander";
import { existsSync, chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, readdirSync, type Stats } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import * as render from "../render.js";
import { scanKeyDir } from "../lib/key-dir.js";
import { loadEd25519PrivateKeyFromFile } from "../mcp-client-assertion.js";
import { defaultAdminPassPath, defaultKeysDir, isLocalBase, resolveAdminUser, resolveLocalAdminPass } from "../lib/auth-resolve.js";
import { probeInstanceIds, type OpsEndpoint } from "../lib/instance-identity-row.js";
import { InstanceGuardRefusal } from "../lib/guarded-instance-fetch.js";
import { instanceOpsFetcher, instanceRestRequest, type InstanceCredential } from "../lib/instance-credential-send.js";
import { SEED_OWNER_SUFFIX, readSeedOwnerAt } from "../keystore.js";
import {
  describeAgentGateFinding,
  classifyKeyFile,
  classifyOwnedNodeSeed,
  isNodeKeyId,
  partitionKeyIds,
  resolveCollisionSafeName,
  pruneDateStamp,
  PRUNED_DIR_NAME,
  type AgentGateState,
  type KeyPruneClass,
} from "../doctor-client.js";

export type KeysCli = {
  checkAgentRegistered: (
    baseUrl: string,
    agentId: string,
    keysDir: string,
  ) => Promise<{ state: AgentGateState; detail?: string }>;
  probeFlairReachable: (url: string, timeoutMs?: number) => Promise<boolean>;
  resolveBaseUrl: (opts: { target?: string; url?: string; port?: string | number }) => string;
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  resolveHttpPort: (opts: { port?: string | number; dataDir?: string }) => number;
  readPortFromHarperConfig: (dataDir: string) => number | null;
};

let cli: KeysCli;

/** Bind shared CLI helpers. cli.ts calls this immediately before register(program). */
export function bindCli(fns: KeysCli): void {
  cli = fns;
}

const checkAgentRegistered = (
  baseUrl: string,
  agentId: string,
  keysDir: string,
): Promise<{ state: AgentGateState; detail?: string }> => cli.checkAgentRegistered(baseUrl, agentId, keysDir);

const probeFlairReachable = (url: string, timeoutMs?: number): Promise<boolean> =>
  cli.probeFlairReachable(url, timeoutMs);

const resolveBaseUrl = (opts: { target?: string; url?: string; port?: string | number }): string =>
  cli.resolveBaseUrl(opts);

const resolveOpsPort = (opts: { opsPort?: string | number; port?: string | number }): number =>
  cli.resolveOpsPort(opts);

const resolveHttpPort = (opts: { port?: string | number; dataDir?: string }): number =>
  cli.resolveHttpPort(opts);

// ─── flair keys ────────────────────────────────────────────────────────────────
// flair#734 — recoverable cleanup of stale/unregistered/invalid key files in
// the key dir. Follow-up to #731's doctor agent-iteration, which made this
// state visible (every stale key renders as a "not registered" gate finding,
// src/doctor-client.ts describeAgentGateFinding) but shipped no way to act on
// it — every doctor run just re-reported the same noise, and the dir kept
// accreting e2e-test leftovers. `agent remove <id>` already handles the
// REGISTERED case (agent + key together); this fills the gap for keys with no
// agent behind them at all: test leftovers, renamed-agent leftovers, and
// files that were never valid Ed25519 seeds to begin with.
//
// classifyKeysDir/applyKeyPrune are exported (not inlined in the action) so
// they're directly unit-testable with a mocked fetch + a temp keys dir, same
// pattern as checkAgentRegistered/probeFlairReachable above (see
// test/unit/doctor-client-network.test.ts) — no subprocess, no real ~/.flair.

export interface KeysPruneEntry {
  name: string;
  class: KeyPruneClass;
  reason: string;
  agentId?: string;
}

/** What the Instance-table read established for the orphan check. */
export type InstanceIdsRead =
  | { state: "read"; ids: string[]; agentIds?: string[] | null; agentReadReason?: string; dataDir?: string }
  | { state: "unreadable"; reason: string; bindingRefused?: boolean };

export interface KeysPruneResult {
  /** Refused runs return no entries. */
  aborted: boolean;
  abortReason?: string;
  entries: KeysPruneEntry[];
  /** Null when no node-shaped seed needed a reference check. */
  orphanRead: InstanceIdsRead | null;
}

/** Best-effort seed-validity check for a `.key` file: does it parse via any
 *  of the formats loadEd25519PrivateKeyFromFile (src/mcp-client-assertion.ts
 *  — the same loader `flair mcp token` uses) accepts? Never throws — used
 *  only to decide "unidentified" vs. "worth a registration check", not to
 *  actually sign anything. An unparseable file is not junk: the keys dir is
 *  also where FileKeyStore writes AES-256-GCM blobs (flair#1026). */
function isValidPrivateKeySeedFile(keyPath: string): boolean {
  try {
    loadEd25519PrivateKeyFromFile(keyPath);
    return true;
  } catch {
    return false;
  }
}

/** Classify files without moving them; node-shaped seeds are report-only (#2200). */
export async function classifyKeysDir(
  keysDir: string,
  baseUrl: string,
  readInstanceIds: () => Promise<InstanceIdsRead>,
): Promise<KeysPruneResult> {
  if (!existsSync(keysDir)) return { aborted: false, entries: [], orphanRead: null };

  // One walk, shared with doctor and status (flair#3077).
  const scan = scanKeyDir(keysDir);
  if (scan.state === "unreadable") throw scan.error;
  const entries: KeysPruneEntry[] = [];
  const candidates: Array<{ name: string; agentId: string }> = [];

  for (const e of scan.entries) {
    if (e.kind === "dir") {
      entries.push({
        name: e.name,
        class: "ignored",
        reason: e.name === PRUNED_DIR_NAME ? "prune archive directory" : "directory (not a key file)",
      });
      continue;
    }
    if (e.kind === "other") {
      entries.push({ name: e.name, class: "ignored", reason: "not a .key file" });
      continue;
    }
    candidates.push({ name: e.name, agentId: e.name.slice(0, -".key".length) });
  }

  const { nodeKeyIds } = partitionKeyIds(candidates.map((c) => c.agentId), keysDir);
  const orphanRead = nodeKeyIds.length > 0 ? await readInstanceIds() : null;
  if (orphanRead?.state === "unreadable" && orphanRead.bindingRefused) {
    return { aborted: true, abortReason: orphanRead.reason, entries: [], orphanRead };
  }
  const instanceIds = orphanRead?.state === "read" ? orphanRead.ids : null;
  const targetDataDir = orphanRead?.state === "read" ? orphanRead.dataDir ?? null : null;

  for (const c of candidates) {
    const keyPath = join(keysDir, c.name);

    if (isNodeKeyId(c.agentId, keysDir)) {
      const ownerPath = join(keysDir, `${c.name}${SEED_OWNER_SUFFIX}`);
      const decision = classifyOwnedNodeSeed(c.agentId, instanceIds, baseUrl,
        orphanRead?.state === "read" ? orphanRead.agentIds ?? null : null,
        { owner: readSeedOwnerAt(ownerPath), keyPath, ownerPath, targetDataDir },
        orphanRead?.state === "read" ? orphanRead.agentReadReason : orphanRead?.reason);
      entries.push({ name: c.name, class: decision.class, reason: decision.reason, agentId: c.agentId });
      continue;
    }

    if (!isValidPrivateKeySeedFile(keyPath)) {
      const decision = classifyKeyFile(c.agentId, false, null, baseUrl);
      entries.push({ name: c.name, class: decision.class, reason: decision.reason, agentId: c.agentId });
      continue;
    }

    const reg = await checkAgentRegistered(baseUrl, c.agentId, keysDir);
    if (reg.state === "unreachable") {
      return {
        aborted: true,
        abortReason:
          `could not reach ${baseUrl} to verify agent '${c.agentId}' is registered` +
          `${reg.detail ? ` (${reg.detail})` : ""} — aborting; nothing was classified or moved. ` +
          `Pass --instance <url> to target a different instance.`,
        entries: [],
        orphanRead,
      };
    }
    // flair#1023 added "key-unreadable". It cannot occur here — this key's
    // seed already parsed via isValidPrivateKeySeedFile above — but is
    // handled explicitly rather than folded into the else: a key that will
    // not load is "unidentified", not prunable "invalid" (flair#1026).
    const decision = reg.state === "key-unreadable"
      ? classifyKeyFile(c.agentId, false, null, baseUrl)
      : classifyKeyFile(c.agentId, true, { state: reg.state, detail: reg.detail }, baseUrl);
    entries.push({ name: c.name, class: decision.class, reason: decision.reason, agentId: c.agentId });
  }

  return { aborted: false, entries, orphanRead };
}

/** Sidecar path type without following symlinks (lstat). */
type SidecarPathKind =
  | { kind: "absent" }
  | { kind: "regular" }
  | { kind: "refused"; type: string }
  | { kind: "unreadable"; error: string };

/** Classify the path where `key`'s ownership sidecar would be (lstat — a symlink
 *  is reported as itself, never followed). A failed lstat that is not ENOENT
 *  is `unreadable`, not `absent`: prune must not move the key on unknown
 *  evidence. */
function sidecarPathKind(ownerPath: string): SidecarPathKind {
  let st: Stats;
  try {
    st = lstatSync(ownerPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", error: code ?? String(err) };
  }
  if (st.isFile()) return { kind: "regular" };
  if (st.isSymbolicLink()) return { kind: "refused", type: "symbolic link" };
  if (st.isDirectory()) return { kind: "refused", type: "directory" };
  if (st.isFIFO()) return { kind: "refused", type: "FIFO" };
  if (st.isSocket()) return { kind: "refused", type: "socket" };
  return { kind: "refused", type: "not a regular file" };
}

/** A key moved into the archive, with its destination path. */
export interface KeysPruneMove {
  name: string;
  movedTo: string;
}

/** A prunable key left where it was, with why. */
export interface KeysPruneSkip {
  name: string;
  ownerPath: string;
  reason: string;
}

/** The outcome of an --apply run: what moved and what was left in place. */
export interface KeysPruneOutcome {
  moved: KeysPruneMove[];
  skipped: KeysPruneSkip[];
}

/** Owner-only: no group or world permission bits. */
const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_KEY_MODE = 0o600;

function modeText(stats: Stats): string {
  return (stats.mode & 0o777).toString(8).padStart(4, "0");
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** Render a path as one shell word, so a remedy can be pasted for a path with
 *  spaces or shell characters. */
function shellWord(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/** Create `dir` if absent, then require it to be a directory this user owns
 *  with no group or world bits. A symlink, a non-directory or another owner's
 *  directory is refused before anything moves; an existing wider directory is
 *  tightened, and the mode is read back. Ownership is checked only where
 *  `process.getuid` is available; where it is not, the move is refused before
 *  anything is created. */
function ensureArchiveComponent(
  dir: string,
  chmod: (path: string, mode: number) => void,
): void {
  const uid = currentUid();
  if (uid === undefined) {
    throw new Error(
      `${dir}: cannot establish that the archive path is owned by the current user because process.getuid is unavailable on this platform; nothing was moved — re-run without --apply to report stale keys without archiving them`,
    );
  }
  let stats: Stats;
  try {
    stats = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      mkdirSync(dir, { mode: OWNER_ONLY_DIR_MODE });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
    }
    stats = lstatSync(dir);
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`${dir} is a symlink; the archive path must be a directory this user owns, so nothing was moved`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${dir} is not a directory; the archive path must be a directory this user owns, so nothing was moved`);
  }
  if (stats.uid !== uid) {
    throw new Error(`${dir} is not owned by the current user; the archive path must be a directory this user owns, so nothing was moved`);
  }
  if ((stats.mode & 0o077) !== 0) {
    try {
      chmod(dir, OWNER_ONLY_DIR_MODE);
    } catch (error) {
      throw new Error(`${dir} is mode ${modeText(stats)}; run \`chmod 700 ${shellWord(dir)}\` to make it owner-only`, { cause: error });
    }
    stats = lstatSync(dir);
    if ((stats.mode & 0o077) !== 0) {
      throw new Error(`${dir} is mode ${modeText(stats)} after tightening; run \`chmod 700 ${shellWord(dir)}\` to make it owner-only`);
    }
  }
}

/** Tighten an archived private key to 0600 after the move, read back. */
function tightenArchivedKey(
  path: string,
  chmod: (path: string, mode: number) => void,
  lstat: (path: string) => Stats,
): void {
  try {
    chmod(path, OWNER_ONLY_KEY_MODE);
  } catch (error) {
    throw new Error(`${path} could not be made owner-only after the move; run \`chmod 600 ${shellWord(path)}\``, { cause: error });
  }
  let stats: Stats;
  try {
    stats = lstat(path);
  } catch (error) {
    throw new Error(
      `${path} was moved to the archive but could not be checked after the move; ` +
        `inspect the named path and its mode before repairing it with \`chmod 600 ${shellWord(path)}\``,
      { cause: error },
    );
  }
  if ((stats.mode & 0o777) !== OWNER_ONLY_KEY_MODE) {
    throw new Error(`${path} is mode ${modeText(stats)} after the move; run \`chmod 600 ${shellWord(path)}\``);
  }
}

/** Resolve the keys directory `prune --apply` scans and moves from.
 *  Strips trailing separators and `/.` components from the written path, then
 *  resolves the parent: the result keeps the directory's own name (so a
 *  symlinked keys directory stays visible as one) but has no symlinked
 *  parent. A remaining `.` or a terminal `..` is refused rather than resolved. */
export function resolvePruneKeysDir(written: string): string {
  let writtenPath = written;
  for (;;) {
    if (writtenPath.length > 1 && writtenPath.endsWith(sep)) {
      writtenPath = writtenPath.slice(0, -1);
      continue;
    }
    if (writtenPath.length >= 2 && writtenPath.endsWith(`${sep}.`)) {
      writtenPath = writtenPath.slice(0, -2) || sep;
      continue;
    }
    break;
  }
  if (writtenPath === "" || writtenPath === ".") {
    throw new Error(`${written} is the working directory, not a keys directory; pass the keys directory's path; nothing was moved`);
  }
  if (basename(writtenPath) === "..") {
    throw new Error(`${written} ends in .., which this command will not resolve; pass the keys directory's path; nothing was moved`);
  }
  let realParent: string;
  try {
    realParent = realpathSync(dirname(writtenPath));
  } catch (error) {
    throw new Error(`${written}: could not resolve the real path of its parent (${(error as Error).message}); nothing was moved`, { cause: error });
  }
  return join(realParent, basename(writtenPath));
}

/** Refuse a keys directory before `prune --apply` moves anything into it.
 *  Called with the resolved path from resolvePruneKeysDir. These are POSIX
 *  ownership and mode-bit checks: a symlink, a non-directory, a directory the
 *  current user does not own, or one with a group or other write bit is
 *  refused, and so is every ancestor on that real path that neither the
 *  current user nor root owns, or that has a group or other write bit without
 *  the sticky bit. Read-only for the keys directory and its ancestors: no mode
 *  is changed here. Only the policy refusals carry a remedy; an inspection
 *  failure carries none. */
function assertKeysDirWritable(keysDir: string, lstat: (path: string) => Stats): void {
  const uid = currentUid();
  if (uid === undefined) {
    throw new Error(
      `${keysDir}: cannot establish that the keys directory is owned by the current user because process.getuid is unavailable on this platform; nothing was moved — re-run without --apply to report stale keys without archiving them`,
    );
  }
  const refuse = (dir: string, rule: string, remedy: string): never => {
    throw new Error(`${dir} ${rule}; ${remedy}, so nothing was moved`);
  };
  let stats: Stats;
  try {
    stats = lstat(keysDir);
  } catch (error) {
    throw new Error(`${keysDir} could not be checked (${(error as Error).message}); nothing was moved`, { cause: error });
  }
  if (stats.isSymbolicLink()) {
    refuse(keysDir, "is a symlink and prune --apply will not write through it", "pass the real directory with --keys-dir");
  }
  if (!stats.isDirectory()) {
    refuse(keysDir, "is not a directory", "point --keys-dir at a real directory");
  }
  if (stats.uid !== uid) {
    refuse(keysDir, "is not owned by the current user", "point --keys-dir at a directory this user owns");
  }
  if ((stats.mode & 0o022) !== 0) {
    refuse(keysDir, `has a group or other write bit (mode ${modeText(stats)})`, `run \`chmod go-w ${shellWord(keysDir)}\``);
  }
  let ancestor: string;
  try {
    ancestor = realpathSync(dirname(keysDir));
  } catch (error) {
    throw new Error(`${keysDir}: could not resolve the real path of its parent (${(error as Error).message}); nothing was moved`, { cause: error });
  }
  for (;;) {
    let st: Stats;
    try {
      st = lstat(ancestor);
    } catch (error) {
      throw new Error(`${ancestor} could not be checked (${(error as Error).message}); nothing was moved`, { cause: error });
    }
    if (st.uid !== uid && st.uid !== 0) {
      refuse(ancestor, "is an ancestor of the keys directory and is not owned by the current user or root", "choose a keys directory under a parent this user owns");
    }
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
      refuse(
        ancestor,
        `is an ancestor of the keys directory, has a group or other write bit (mode ${modeText(st)}) and has no sticky bit`,
        `run \`chmod go-w ${shellWord(ancestor)}\` or choose a keys directory under an owner-only parent`,
      );
    }
    if (ancestor === "/") break;
    ancestor = dirname(ancestor);
  }
}

/** Archive prunable agent keys; node-shaped files without .pub stay in place.
 *  Every check and every move uses the resolved keys directory from
 *  resolvePruneKeysDir, so a directory written through a symlinked parent is
 *  archived under its real path.
 *  The post-move check tests the archive path's type, not object identity.
 *  The source path can change after pre-move/absence checks; the archive path
 *  can change between move and check or after the check, before the key moves. */
export function applyKeyPrune(
  keysDir: string,
  entries: KeysPruneEntry[],
  dateStamp: string,
  move: typeof renameSync = renameSync,
  chmod: (path: string, mode: number) => void = chmodSync,
  lstat: (path: string) => Stats = lstatSync,
): KeysPruneOutcome {
  const canonical = resolvePruneKeysDir(keysDir);
  if (canonical !== keysDir) {
    throw new Error(`the keys directory resolves to ${canonical}, not ${keysDir}; nothing was moved`);
  }
  const prunable = entries.filter((e) => {
    const nodeShaped = isNodeKeyId(e.name.replace(/\.key$/, ""), canonical);
    return !nodeShaped && (e.class === "stale" || e.class === "invalid");
  });
  const moved: KeysPruneMove[] = [];
  const skipped: KeysPruneSkip[] = [];
  if (prunable.length === 0) return { moved, skipped };

  const destDir = join(canonical, PRUNED_DIR_NAME, dateStamp);
  // The keys directory is checked once, before the first move; the archive
  // components are checked and created before the first attempted move.
  assertKeysDirWritable(canonical, lstat);
  let existing: Set<string> | undefined;
  const archiveNames = (): Set<string> => {
    if (!existing) {
      ensureArchiveComponent(join(canonical, PRUNED_DIR_NAME), chmod);
      ensureArchiveComponent(destDir, chmod);
      existing = new Set(readdirSync(destDir));
    }
    return existing;
  };

  for (const e of prunable) {
    const fromOwner = join(canonical, `${e.name}${SEED_OWNER_SUFFIX}`);
    const ownerKind = sidecarPathKind(fromOwner);
    if (ownerKind.kind === "refused" || ownerKind.kind === "unreadable") {
      const why = ownerKind.kind === "refused"
        ? `${fromOwner} is a ${ownerKind.type}, not a regular file`
        : `${fromOwner} could not be checked (${ownerKind.error})`;
      skipped.push({
        name: e.name,
        ownerPath: fromOwner,
        reason: `${why}; the key and the sidecar path are left in place`,
      });
      continue;
    }

    const names = archiveNames();
    const destName = resolveCollisionSafeName(names, e.name);
    names.add(destName);
    const from = join(canonical, e.name);
    const to = join(destDir, destName);
    const destOwnerName = resolveCollisionSafeName(names, `${destName}${SEED_OWNER_SUFFIX}`);
    const toOwner = join(destDir, destOwnerName);
    let ownerMoved = false;
    try {
      move(fromOwner, toOwner);
      ownerMoved = true;
      names.add(destOwnerName);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (sidecarPathKind(fromOwner).kind !== "absent") {
        skipped.push({
          name: e.name,
          ownerPath: fromOwner,
          reason: `${fromOwner} changed during the move attempt; the key is left in place`,
        });
        continue;
      }
    }
    if (ownerMoved) {
      const movedKind = sidecarPathKind(toOwner);
      if (movedKind.kind !== "regular") {
        move(toOwner, fromOwner);
        names.delete(destOwnerName);
        const why = movedKind.kind === "refused"
          ? `is a ${movedKind.type}, not a regular file`
          : movedKind.kind === "unreadable"
            ? `could not be checked (${movedKind.error})`
            : "was absent at its destination";
        skipped.push({
          name: e.name,
          ownerPath: fromOwner,
          reason: `${toOwner} ${why}; the archive-path entry was moved back and the key stayed active`,
        });
        continue;
      }
    }
    try {
      move(from, to);
    } catch (err) {
      if (ownerMoved) move(toOwner, fromOwner);
      throw err;
    }
    tightenArchivedKey(to, chmod, lstat);
    moved.push({ name: e.name, movedTo: to });
  }
  return { moved, skipped };
}

/**
 * Require the HTTP target's Instance id to match the sole ops Instance id.
 * Both reads carry the local admin credential only through this command's
 * credential guard for the target and its ops port (flair#3232): /HealthDetail
 * as a REST request (a refused credential yields to an agent key's signature),
 * the ops read as an operations-API request. A refusal with no signed
 * replacement ends the read as a refused binding, so `flair keys prune` exits 1
 * with the refusal and moves nothing.
 */
export function makeReadInstanceIds(deps: {
  baseUrl: string;
  port?: string | number;
  dataDir?: string;
  resolveHttpPort: (opts: { port?: string | number }) => number;
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  resolveAdminPass?: () => string | undefined;
  probe?: (endpoint: OpsEndpoint) => Promise<InstanceIdsRead>;
}): () => Promise<InstanceIdsRead> {
  const { baseUrl, port, dataDir } = deps;
  const resolveAdminPass = deps.resolveAdminPass ?? (() => resolveLocalAdminPass(undefined));
  const probe = deps.probe ?? probeInstanceIds;
  return async () => {
    if (dataDir !== undefined) {
      return {
        state: "unreadable",
        bindingRefused: true,
        reason: `Data directory ${dataDir} refused: its identity cannot be verified against the running target ${baseUrl}; nothing moved`,
      };
    }
    let target: URL;
    try { target = new URL(baseUrl); } catch {
      return { state: "unreadable", reason: "invalid target URL" };
    }
    if (!isLocalBase(baseUrl)) {
      return {
        state: "unreadable",
        reason: `the Instance rows are read through the local ops API, and ${baseUrl} is not on this host`,
      };
    }
    if (target.protocol !== "http:" || target.username || target.password ||
        target.pathname !== "/" || target.search || target.hash) {
      return { state: "unreadable", reason: "target is not a direct local HTTP endpoint" };
    }
    const httpPort = Number(target.port || 80);
    if (httpPort !== deps.resolveHttpPort({ port })) {
      return { state: "unreadable", reason: `the ops port for ${baseUrl} is not known on this host` };
    }
    const opsPort = deps.resolveOpsPort({ port });
    if (opsPort !== httpPort - 1) {
      return { state: "unreadable", reason: `selected ops port ${opsPort} differs from target-derived ops port ${httpPort - 1}` };
    }
    let pass: string | undefined;
    try {
      pass = resolveAdminPass();
    } catch (err: unknown) {
      return { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
    }
    if (!pass?.trim()) {
      return { state: "unreadable", reason: `no local admin credential at ${defaultAdminPassPath()} to read the Instance rows with` };
    }
    const credential: InstanceCredential = {
      scheme: "basic",
      user: resolveAdminUser(undefined),
      secret: pass,
      source: pass === process.env.FLAIR_ADMIN_PASS ? "FLAIR_ADMIN_PASS" : "~/.flair/admin-pass",
    };
    const opsUrl = `http://127.0.0.1:${opsPort}`;
    const endpoints = { httpUrl: target.origin, opsUrl };
    const refused = (err: InstanceGuardRefusal): InstanceIdsRead => ({ state: "unreadable", bindingRefused: true, reason: err.message });
    let targetId: string;
    try {
      const detail = await instanceRestRequest(endpoints, credential, "GET", "/HealthDetail", undefined, {
        agentId: process.env.FLAIR_AGENT_ID,
        deadlineMs: 10_000,
      });
      const instance = detail?.federation?.instance;
      if (instance?.multiple || instance?.unreadable || typeof instance?.id !== "string" || !instance.id.trim()) {
        throw new Error("HealthDetail returned no single Instance id");
      }
      targetId = instance.id;
    } catch (err: unknown) {
      if (err instanceof InstanceGuardRefusal) return refused(err);
      return { state: "unreadable", reason: `target identity unreadable (${err instanceof Error ? err.message : String(err)})` };
    }
    // The ops read gets no credential of its own: the helper's fetch sets it, through the guard.
    const opsFetch = instanceOpsFetcher(endpoints, credential);
    let opsRefusal: InstanceGuardRefusal | undefined;
    const read = await probe({
      opsUrl,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        try {
          return await opsFetch(input instanceof Request ? input.url : input, init);
        } catch (err) {
          if (err instanceof InstanceGuardRefusal) opsRefusal ??= err;
          throw err;
        }
      }) as typeof fetch,
    });
    if (opsRefusal !== undefined) return refused(opsRefusal);
    if (read.state === "unreadable") return read;
    if (read.ids.length !== 1) {
      return { state: "unreadable", reason: "ops identity unreadable: expected a single Instance id" };
    }
    if (read.ids[0] !== targetId) {
      return { state: "unreadable", reason: "target/ops Instance id mismatch" };
    }
    return { ...read, dataDir };
  };
}

/** Register the `flair keys` command group (flair#1629). */
export function register(program: Command): void {
  const keys = program.command("keys").description("Manage Ed25519 key files in the key directory");

  keys
    .command("prune")
    .description("Move stale/unregistered agent keys to <keysDir>/.pruned/<date>/; node-shaped files without .pub stay report-only — dry-run by default")
    .option("--apply", "Actually move prunable keys (default: dry-run, prints what would move and why)")
    .option("--keys-dir <dir>", "Directory to scan for key files (else FLAIR_KEY_DIR, ~/.flair/keys)")
    .option("--instance <url>", "Flair instance to check registration against (else FLAIR_TARGET/FLAIR_URL/config)")
    .option("--port <port>", "Harper HTTP port (used when --instance/FLAIR_URL/FLAIR_TARGET are not set)")
    .action(async (opts) => {
      let keysDir: string = opts.keysDir ?? process.env.FLAIR_KEY_DIR ?? defaultKeysDir();
      const apply = !!opts.apply;
      if (apply) {
        try {
          keysDir = resolvePruneKeysDir(keysDir);
        } catch (err) {
          console.error(`  ${render.icons.error} ${(err as Error).message}`);
          console.log("");
          process.exit(1);
        }
      }
      const baseUrl = resolveBaseUrl({ target: opts.instance, port: opts.port });
      const readInstanceIds = makeReadInstanceIds({
        baseUrl, port: opts.port, resolveHttpPort, resolveOpsPort,
      });

      console.log(`\n${render.wrap(render.c.bold, "🔑 Flair Keys Prune")}${apply ? "" : render.wrap(render.c.dim, " (dry run)")}\n`);
      console.log(`  Keys directory: ${render.wrap(render.c.dim, keysDir)}`);
      console.log(`  Instance:       ${render.wrap(render.c.dim, baseUrl)}`);
      console.log("");

      const result = await classifyKeysDir(keysDir, baseUrl, readInstanceIds);
      if (result.aborted) {
        console.error(`  ${render.icons.error} ${result.abortReason}`);
        console.log("");
        process.exit(1);
      }

      const stale = result.entries.filter((e) => e.class === "stale");
      const invalid = result.entries.filter((e) => e.class === "invalid");
      const orphanSeeds = result.entries.filter((e) => e.class === "orphan-seed");
      const orphan = result.entries.filter((e) => e.class === "orphan-candidate");
      const unidentified = result.entries.filter((e) => e.class === "unidentified");
      const kept = result.entries.filter((e) => e.class === "keep");
      const ignored = result.entries.filter((e) => e.class === "ignored");
      const prunable = [...stale, ...invalid, ...orphanSeeds];

      if (stale.length + invalid.length + orphanSeeds.length + orphan.length + unidentified.length + kept.length === 0) {
        console.log(`  ${render.icons.ok} No key files found in ${render.wrap(render.c.dim, keysDir)} — nothing to prune.`);
        console.log("");
        return;
      }

      for (const e of prunable) {
        const icon = e.class === "invalid" ? render.icons.error : render.icons.warn;
        const label = e.class === "orphan-seed" ? "orphan instance seed" : e.class;
        console.log(`  ${icon} ${render.wrap(render.c.bold, e.name)} — ${label}: ${e.reason}`);
      }
      for (const e of orphan) {
        console.log(`  ${render.icons.info} ${render.wrap(render.c.bold, e.name)} — orphan candidate: ${e.reason}`);
      }
      for (const e of unidentified) {
        console.log(`  ${render.icons.warn} ${render.wrap(render.c.bold, e.name)} — unidentified: ${e.reason}`);
      }
      for (const e of kept) {
        console.log(`  ${render.icons.ok} ${render.wrap(render.c.bold, e.name)} — ${e.reason}`);
      }
      if (result.orphanRead?.state === "unreadable") {
        console.log(
          `  ${render.icons.warn} ${render.wrap(render.c.yellow, `Instance reference check unavailable (${result.orphanRead.reason}) — no orphan candidates determined.`)}`,
        );
      }

      if (!apply) {
        console.log("");
        console.log(
          `  ${render.wrap(render.c.dim, `${prunable.length} prunable (${stale.length} stale, ${invalid.length} invalid, ${orphanSeeds.length} orphan instance seed(s)), ${orphan.length} orphan candidate(s) (left in place), ${kept.length} kept, ${unidentified.length} unidentified (left in place), ${ignored.length} ignored`)}`,
        );
        if (prunable.length > 0) {
          console.log(`  ${render.wrap(render.c.dim, "Run with --apply to move prunable keys (keys with refused sidecars stay in place) to")} ${join(keysDir, PRUNED_DIR_NAME, pruneDateStamp())}`);
        }
        console.log("");
        return;
      }

      const { moved, skipped } = applyKeyPrune(keysDir, result.entries, pruneDateStamp());
      console.log("");
      for (const m of moved) {
        console.log(`  ${render.icons.ok} moved ${m.name} -> ${m.movedTo}`);
      }
      for (const s of skipped) {
        console.log(`  ${render.icons.warn} ${render.wrap(render.c.bold, s.name)} — not moved: ${s.reason}`);
      }
      console.log(`\n  ${render.wrap(render.c.bold, String(moved.length))} moved, ${skipped.length} left in place, ${orphan.length} orphan candidate(s) (left in place), ${kept.length} kept, ${unidentified.length} unidentified (left in place), ${ignored.length} ignored\n`);
    });
}
