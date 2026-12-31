import { spawn, execFileSync, ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { mkdtemp, rm, cp, mkdir, writeFile } from "node:fs/promises";
import { existsSync, rmSync, readdirSync, readFileSync, realpathSync, appendFileSync, statSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyOrphanHarperKill,
  hasScratchOwnerStamp,
  scratchOwnerIsLive,
  writeScratchOwnerStamp,
} from "../../src/lib/scratch-owner.js";
import { isStartTimeMatch } from "../../src/lib/daemon-liveness.js";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.js";
import { assertFlairDistFresh } from "./dist-freshness.js";
import { waitForFlairReady } from "./flair-readiness.js";
import { assertSocketOwnerTool, checkHttpPortOwner, PortInUseError } from "./harper-http-owner.js";

// flair#1450: test-harness Harper only. NODE_OPTIONS --require of this file
// makes the child exit on EPIPE / reparent rather than loop into a multi-GB
// log. Production / spoke Harpers are not spawned through startHarper and
// never receive this preload.
const HELPER_DIR = dirname(fileURLToPath(import.meta.url));
export const ORPHAN_EXIT_PRELOAD = join(HELPER_DIR, "harper-orphan-exit.cjs");

/** Merge `--require=<orphan-exit preload>` into NODE_OPTIONS without clobbering. */
export function applyOrphanExitPreload(env: Record<string, string>): Record<string, string> {
  const flag = `--require=${ORPHAN_EXIT_PRELOAD}`;
  const existing = env.NODE_OPTIONS ?? "";
  if (existing.includes("harper-orphan-exit.cjs")) return env;
  env.NODE_OPTIONS = existing.length > 0 ? `${existing} ${flag}` : flag;
  return env;
}

// ─── Leak backstop: clean up even when the test framework never gets to ──────
//
// `stopHarper` is correct when it is CALLED. The leak is that it often is not:
// if a `beforeAll` throws or times out, `afterAll` does not run, and the spawned
// Harper survives holding its ~3 GB install tree open.
//
// Measured on rockit 2026-08-05, after a night of integration runs: NINE orphaned
// `flair-test-*` trees totalling 27 GB, held open by four abandoned `harper dev`
// processes — two of them FOUR DAYS old. The disk hit 0 bytes and no command
// could run at all, because every tool needs to write before it executes.
//
// Deleting the directories alone would not have helped: a file held open by a
// live process does not return its blocks. The process has to die first, which
// is why this tracks processes rather than just paths.
//
// So: every instance registers here on spawn and deregisters on clean stop, and
// a process-exit hook kills whatever is left. Exit handlers must be SYNCHRONOUS,
// hence `process.kill` + `rmSync` rather than the async paths `stopHarper` uses.
const LIVE_INSTANCES = new Set<{ pid?: number; installDir?: string; owns: boolean }>();
let exitHookInstalled = false;

/**
 * Is `pid` still a direct child of this process?
 *
 * The reaper's one real hazard is pid REUSE: a tracked Harper dies on its own,
 * the OS reuses its pid, and the exit hook SIGKILLs whatever now holds it.
 * Sherlock found that window on review and judged it acceptable because "the
 * blast radius is a test runner process on a dev machine."
 *
 * That is true in general and FALSE HERE. rockit runs production Flair
 * (~/flair-prod, serving :9926) alongside these tests. A wrong kill on this
 * machine can hit production — which is exactly the July 2026 incident, where a
 * `pkill -f harper` took prod down. Rebuilding that with better manners is still
 * rebuilding it.
 *
 * A spawned Harper is our CHILD. Production is not, and neither is any unrelated
 * process that inherits a recycled pid. Checking parentage costs one `ps` at
 * exit and turns "kill whatever holds this pid" into "kill it only if it is
 * still the child we started".
 *
 * Not atomic — the pid could in principle be reused between this check and the
 * kill — but it removes the entire class of victim that matters, since nothing
 * we did not spawn is ever our child. Fails CLOSED: if parentage cannot be
 * determined, the process is left alone and the tree is left behind. A leaked
 * directory is recoverable; a killed production instance is not.
 */
function isOwnChild(pid: number): boolean {
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
    return Number(out.trim()) === process.pid;
  } catch {
    return false; // gone, or unknowable — either way, do not kill it
  }
}

function reapLiveInstances(): void {
  for (const inst of LIVE_INSTANCES) {
    if (inst.pid && isOwnChild(inst.pid)) {
      try { process.kill(inst.pid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (inst.installDir && inst.owns) {
      try { rmSync(inst.installDir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
    }
  }
  LIVE_INSTANCES.clear();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", reapLiveInstances);
  // ── NO SIGNAL HANDLERS HERE. This is deliberate. ──────────────────────────
  //
  // A signal handler looked obviously right: an interrupted run should still
  // reap, and CI cancellation IS SIGTERM, so without one every cancelled run
  // leaks the original 27 GB incident again. Kern reviewed that reasoning and
  // agreed. We were both wrong, and the evidence is unambiguous.
  //
  // test/integration/federation-watch.test.ts SIGTERMs the TEST RUNNER ITSELF,
  // three times, as its fixture — and says so at line 74: "This sends SIGTERM to
  // the test-runner process itself." A global handler here intercepts that,
  // re-raises, and kills the run. Measured: the suite died after 53 of 58 files
  // with exit 143, in federation-watch, on a lane that is otherwise green and
  // where `exit code 143` appears zero times.
  //
  // So this harness cannot own a process-wide signal handler: its own tests use
  // signals as data. Any handler is either wrong for them or useless for us, and
  // "wrong for them" is silent — it truncates a suite rather than failing a test.
  //
  // What is left: the exit hook, which covers clean exits including a suite that
  // finishes with instances still tracked. An interrupted or cancelled run will
  // still leak in *this* process — that is the accepted cost of no signal
  // handlers. sweepStaleHarperTrees() on the NEXT startHarper removes the
  // abandoned trees, and countStaleHarperTrees() makes a leftover visible as a
  // test failure instead of at 0 bytes free.
}

/**
 * How many abandoned `flair-test-*` trees are sitting in the temp dir.
 *
 * Surfaced so a leak fails a TEST rather than a machine three hours later. The
 * incident above was invisible until the disk was full: nothing counted, so
 * nothing complained, and the only signal was every command failing at once.
 */
export function countStaleHarperTrees(): number {
  try {
    return readdirSync(tmpdir()).filter((n) => n.startsWith("flair-test-")).length;
  } catch {
    return 0;
  }
}

/** Grace for *unstamped* leftovers only (stamp not written yet, or a tree
 *  from before the owner file existed). Stamped trees use pid liveness;
 *  directory mtime is not a liveness signal. */
export const STALE_HARPER_TREE_MS = 2 * 60 * 60 * 1000;

/**
 * Kill one stamped Harper pid. Re-checks start time immediately before
 * signalling: a mismatch or unreadable start time is a recycled pid and
 * we refuse (Kern A1). TERM, bounded wait, then KILL. Never a pattern kill.
 */
function killVerifiedOrphanPid(pid: number, startedAt: number): void {
  const actual = readProcessStartTimeMs(pid);
  if (actual === null || !isStartTimeMatch(actual, startedAt)) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

/**
 * Remove abandoned `flair-test-*` trees left by interrupted runs.
 *
 * A process-exit hook cannot cover SIGKILL, so the next `startHarper` has
 * to sweep what the last one left. Skips dirs this process still tracks
 * and any tree whose owner is still live (pid alive AND start time matches
 * the stamp). A stamped tree whose owner is dead and whose `hdb.pid` still
 * matches the stamped Harper identity is killed (TERM, bounded wait, KILL)
 * then removed — that is the 39.5 GB shape (flair#1372). A start-time
 * **mismatch** removes the tree without killing (pid recycled); that is
 * safe only because `readProcessStartTimeMs` is zone-stable — a TZ-skewed
 * parse must not look like a mismatch or the orphan goes invisible (Kern
 * #1708). A stampless tree with a live `hdb.pid` is left alone (someone
 * else's instance). Directory mtime is only a race guard for unstamped
 * dirs — Linux does not update it when files inside subdirs are appended.
 *
 * @returns number of trees removed
 */
export function sweepStaleHarperTrees(opts?: { olderThanMs?: number }): number {
  const olderThanMs = opts?.olderThanMs ?? STALE_HARPER_TREE_MS;
  const live = new Set(
    [...LIVE_INSTANCES].map((inst) => inst.installDir).filter((d): d is string => Boolean(d)),
  );
  const now = Date.now();
  let names: string[];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith("flair-test-")) continue;
    const dir = join(tmpdir(), name);
    if (live.has(dir)) continue;
    if (scratchOwnerIsLive(dir)) continue;
    const verdict = classifyOrphanHarperKill(dir);
    if (verdict.kind === "pid-disagreement") {
      console.warn(
        `[harper-lifecycle] sweep skipped ${dir}: hdb.pid=${verdict.hdbPid} but stamp harperPid=${verdict.harperPid}`,
      );
      continue;
    }
    if (verdict.kind === "unverified") continue;
    if (verdict.kind === "kill") {
      killVerifiedOrphanPid(verdict.pid, verdict.startedAt);
    }
    try {
      if (!hasScratchOwnerStamp(dir)) {
        const st = statSync(dir);
        if (now - st.mtimeMs < olderThanMs) continue;
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch { /* gone, or not ours to remove */ }
  }
  return removed;
}

const STARTUP_TIMEOUT_MS = 45_000;
// `harper install` into a fresh tree (flair#2824), measured on a 10-core macOS
// host: 3.5–4.0 s idle, up to 14.0 s with one CPU burner per core and up to
// 26.2 s with two per core. A CI macOS runner exceeded the earlier 20 s bound.
const INSTALL_TIMEOUT_MS = 60_000;
// flair#2879: after SIGTERM, wait up to this long for exit; if exit is not
// observed, send SIGKILL and wait up to this long again before reporting.
// The final bound can expire before exit is observed.
const INSTALL_STOP_GRACE_MS = 5_000;
const MAX_SPAWN_ATTEMPTS = 3;

// ─── Lifecycle budgets for before/after hooks (flair#2568) ──────────────────
//
// Bun applies a 5 s default to before/after hooks. That is below what a
// cold-runner Harper boot or stop costs. The hooks flair#2568 found relying on
// that default (or on a bare `120_000` literal) now pass one of the constants
// below; hooks that already carried their own larger explicit budget (180 s,
// 240 s, 300 s, ...) keep it unchanged.
//
// HARPER_STARTUP_BUDGET_MS is the readiness budget: how long a spawned
// Harper's HTTP/ops ports may take to answer before the boot is declared
// failed. Local `startHarper` shares it across schema and route readiness
// unless the caller lowers it (`StartHarperOptions.readinessTimeoutMs`). In
// external mode (`HARPER_HTTP_URL` set) `startHarper` instead waits up to
// `HARPER_START_BUDGET_MS` for the external service, which may still be
// installing. `flair
// init`'s TCP readiness check (`attributeBeforeCredential` in
// src/commands/init.ts) polls under `cli.STARTUP_TIMEOUT_MS`;
// test/unit/harper-lifecycle-budgets.test.ts asserts the two durations are
// equal, so changing one without the other fails there first. Equal durations
// do not make the two readiness decisions equivalent: the probes differ (an
// HTTP request here, a TCP connect there) and so do the points the timers
// start from.
export const HARPER_STARTUP_BUDGET_MS = 60_000;

/**
 * The most a caller may raise the readiness budget to when it opts in with
 * `StartHarperOptions.raiseReadinessBudgetFor`. The default ceiling stays
 * `HARPER_STARTUP_BUDGET_MS`; this named cap exists for the one case that
 * genuinely needs longer than the harness budget (flair#2568's worker-exit
 * case, where Harper's restart ladder takes ~60 s on a 2-vCPU runner).
 */
export const RAISED_READINESS_CAP_MS = 120_000;

/**
 * The hook allowance for a `beforeAll`/`beforeEach` that calls `startHarper`
 * once: the 120 s those hooks already used, named. It is an allowance, not a
 * sum of the stage ceilings — install (60 s), the startup-banner wait (45 s)
 * and readiness (60 s) total 165 s, which exceeds it before spawn retries or
 * overhead. A boot that uses every stage ceiling can therefore still hit Bun's
 * hook timeout first; a hook that needs that guarantee must budget the sum.
 */
export const HARPER_START_BUDGET_MS = 2 * HARPER_STARTUP_BUDGET_MS;

/**
 * The hook allowance for a hook that stops its Harpers: ONE `stopHarper`, or
 * several run concurrently through `stopHarpers`. The wait on each stop is
 * bounded by `HARPER_STOP_DEADLINE_MS` (covering the TERM→SIGKILL wait in
 * `killProcess`, the RocksDB lock wait in `waitForLocksFree` and the
 * install-tree removal); the remaining margin is for the hook's own cleanup. A
 * hook that awaits stops one after another needs the SUM of their deadlines and
 * must not use this constant — the scanner in
 * test/unit/harper-lifecycle-budgets.test.ts refuses that shape when the stops
 * are direct `stopHarper` calls in the hook (not stops a helper makes for it).
 */
export const HARPER_STOP_BUDGET_MS = 30_000;

/**
 * Opt-in: archives logs under `<destination>/<installDir basename>`.
 * `stopHarper` best-effort copies helper-owned local installs' (`ownsInstallDir`)
 * `log` directory, then removes the install root unless `keepInstallDir` is set.
 * A failed `harper run` attempt archives its installDir regardless of ownership;
 * installation failures are not archived. Non-empty captured output is written
 * to `process-output.log`, or `process-output-attempt-<n>.log` for a failed run.
 * A missing archive is ignored; unset, no copy is made.
 */
export const HARPER_LOG_ARCHIVE_ENV = "FLAIR_HARPER_LOG_ARCHIVE_DIR";

// `stopHarper`'s own deadline sits a margin below HARPER_STOP_BUDGET_MS. In a
// hook that makes one stop, or runs its stops concurrently via `stopHarpers`,
// an overrunning stop therefore rejects with the named `HarperStopTimeoutError`
// (pid + the phase it stalled in) before that hook's budget expires. The hook
// REPORTS it only if it lets the rejection propagate: a best-effort hook that
// catches stop failures swallows it, as it swallows every other stop error. A
// stop that fails some other way first (e.g. the lock wait's own error)
// rejects with that error instead.
const HARPER_STOP_MARGIN_MS = 5_000;
const HARPER_STOP_DEADLINE_MS = HARPER_STOP_BUDGET_MS - HARPER_STOP_MARGIN_MS;

// Harper's own startup diagnostic, as harper 5.3.1 prints it to the console
// (server/threads/socketRouter.js `describeStartup`), e.g.
//   HTTP worker slot 0 exited before ready (thread 1, attempt 1, phase loading components)
//   HTTP worker slot 0 has not become ready after 60000ms before ready (thread 1, attempt 1, phase loading components)
// The "exited" line is logged as soon as a worker dies before ready; the "has
// not become ready" line only after Harper's fixed 60 s watchdog, which runs
// alongside the harness's own 60 s readiness deadline from a different start
// point. A stalled worker can therefore fail the harness before or after that
// line exists; when no matching line exists the harness reports its own phase
// label.
const HARPER_STARTUP_DIAGNOSTIC_RE = /before ready \(thread [^,()\n]*, attempt [^,()\n]*, phase ([^)\n]+)\)/g;

/**
 * The phase named by the LAST captured log line matching the shape of Harper's
 * startup diagnostic (above), or null when none matches — callers then report
 * their own phase label. The match is on text, not on who wrote it: the
 * harness captures one combined stdout/stderr stream, so a component that
 * logged a line of the same shape would be read the same way. Anchoring on the
 * shape keeps text that merely says "phase" from being read as one.
 */
export function harperStartupPhase(log: string): string | null {
  let last: string | null = null;
  for (const m of String(log).matchAll(HARPER_STARTUP_DIAGNOSTIC_RE)) last = m[1].trim();
  return last;
}

// ggml's Metal backend logs `ggml_metal_library_init: using embedded metal
// library` when it starts loading its Metal library and `ggml_metal_library_init:
// loaded in <N> sec` when the load ends. On a fresh CI macOS runner that
// load took 40 s inside the readiness window once and had not finished when
// the window closed another time (flair#2824). Both texts are ggml's format
// strings ("%s: using embedded metal library", "%s: loaded in %.3f sec").
const METAL_LIBRARY_EVENT_RE = /ggml_metal_library_init: (?:loaded in ([0-9.]+) sec|using embedded metal library)/g;

/**
 * What the captured log says about the embedding engine's Metal library
 * loads, for the readiness timeout. It counts start lines and "loaded in"
 * lines: when there are more start lines than "loaded in" lines, it says how
 * many loads logged no "loaded in" line, with the last logged duration if there
 * is one; otherwise the duration from the LAST "loaded in" line. If neither form
 * matched, any other `ggml_metal_library_init:` line produces the generic
 * "started and logged no 'loaded in' line" note; with no such line the result is
 * null.
 */
export function metalLibraryLoadNote(log: string): string | null {
  const text = String(log);
  let started = 0;
  let loaded = 0;
  let seconds: string | null = null;
  for (const m of text.matchAll(METAL_LIBRARY_EVENT_RE)) {
    if (m[1] === undefined) started += 1;
    else {
      loaded += 1;
      seconds = m[1];
    }
  }
  if (started > loaded && seconds !== null) {
    return `${started - loaded} of the embedding engine's ${started} Metal library loads (ggml_metal_library_init) logged no "loaded in" line; the last logged load took ${seconds} s`;
  }
  if (started > loaded) {
    return `the embedding engine's Metal library load (ggml_metal_library_init) started and logged no "loaded in" line`;
  }
  if (seconds !== null) return `the embedding engine's Metal library load (ggml_metal_library_init) took ${seconds} s`;
  if (text.includes("ggml_metal_library_init:")) {
    return `the embedding engine's Metal library load (ggml_metal_library_init) started and logged no "loaded in" line`;
  }
  return null;
}

// Harper can log a failed bind and still report startup success: "Failed to bind
// ... listener ... to port" when another process holds the port, "Unable to bind
// to port" for another failure.
// A macOS worker can lose its HTTP bind without logging it; also check ownership.
//
// Match ONLY Harper's specific bind-failure messages — NOT a bare "address already
// in use", which also appears in benign noise like Node's inspector failing to
// attach ("Starting inspector on 127.0.0.1:9229 failed: address already in use"),
// which must not be mistaken for a Harper port-bind failure.
const BIND_ERROR_RE = /Unable to bind to port|Failed to bind .*listener.* to port/i;

// Use harper from node_modules — spawned under node (not bun)
// because bun 1.3.x doesn't support uv_ip6_addr which Harper's NAPI modules need.
const NODE_BIN = process.env.NODE_BIN ?? "node";

// flair#870: flair declares the BARE `harper` package name. The scoped
// `@harperfast/harper` layout is still probed as a fallback because the compat
// lanes (test/compat/*) point `harperBinDir` at an install root produced by an
// OLDER published flair, which declared the scoped name.
/** Env: the default install root holding `node_modules/harper` (flair#3489). */
export const HARPER_BIN_DIR_ENV = "FLAIR_TEST_HARPER_BIN_DIR";
/** Env: the exact harper package version a lane expects (flair#3489). */
export const HARPER_EXPECT_VERSION_ENV = "FLAIR_TEST_EXPECT_HARPER_VERSION";

/** The package names whose `dist/bin/harper.js` the lifecycle runs (see harperBinPath). */
const HARPER_PACKAGE_NAMES = new Set(["harper", "@harperfast/harper", "@harperfast/harper-pro"]);

/**
 * The harper manifest that owns the binary at `harperBin`: the package root
 * three levels above the binary's real path (`<root>/dist/bin/harper.js`),
 * whose package.json must name a harper package. A missing binary, or a
 * manifest of any other package (such as an ancestor flair checkout), is a
 * refusal reason, never a version.
 */
export function owningHarperManifest(harperBin: string): { version: string } | { refusal: string } {
  let real: string;
  try {
    real = realpathSync(harperBin);
  } catch {
    return { refusal: `harper binary not found at ${harperBin}` };
  }
  const root = dirname(dirname(dirname(real)));
  let pkg: { name?: unknown; version?: unknown };
  try {
    pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return { refusal: `no readable package.json owns the harper binary at ${real}` };
  }
  if (typeof pkg?.name !== "string" || !HARPER_PACKAGE_NAMES.has(pkg.name)) {
    return { refusal: `the package owning ${real} is ${JSON.stringify(pkg?.name)}, not a harper package` };
  }
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    return { refusal: `the harper manifest at ${root} has no version` };
  }
  return { version: pkg.version };
}

/** The version from {@link owningHarperManifest}, or null when it refuses. */
export function resolvedHarperVersion(harperBin: string): string | null {
  const owner = owningHarperManifest(harperBin);
  return "version" in owner ? owner.version : null;
}

/**
 * Two-version lanes (flair#3489). With neither env set this does nothing.
 * Otherwise `FLAIR_TEST_EXPECT_HARPER_VERSION` must be non-empty, a set
 * `FLAIR_TEST_HARPER_BIN_DIR` must be non-empty, external-server mode is
 * refused (its version cannot be checked), and the harper manifest owning
 * `harperBin` must declare exactly the expected version. startHarper passes
 * the absolute path it checks here to both of its spawns. `externalHttpURL` is
 * the same import-time snapshot startHarper dispatches on.
 */
export function assertHarperVersionExpectation(
  harperBin: string,
  env: NodeJS.ProcessEnv = process.env,
  externalHttpURL: string | undefined = HARPER_HTTP_URL,
): void {
  const expected = env[HARPER_EXPECT_VERSION_ENV];
  const binDir = env[HARPER_BIN_DIR_ENV];
  if (expected === undefined && binDir === undefined) return;
  if (expected === undefined) {
    throw new Error(`[harper-lifecycle] ${HARPER_EXPECT_VERSION_ENV} is missing while ${HARPER_BIN_DIR_ENV} is set`);
  }
  if (expected.length === 0) {
    throw new Error(`[harper-lifecycle] ${HARPER_EXPECT_VERSION_ENV} is set but empty`);
  }
  if (binDir !== undefined && binDir.length === 0) {
    throw new Error(`[harper-lifecycle] ${HARPER_BIN_DIR_ENV} is empty while ${HARPER_EXPECT_VERSION_ENV}=${expected} is set`);
  }
  if (externalHttpURL) {
    throw new Error(
      `[harper-lifecycle] refused external-server mode (HARPER_HTTP_URL is set) while ${HARPER_EXPECT_VERSION_ENV}=${expected} is set: the external server's harper version cannot be checked`,
    );
  }
  const owner = owningHarperManifest(harperBin);
  if ("refusal" in owner) {
    throw new Error(`[harper-lifecycle] ${HARPER_EXPECT_VERSION_ENV}=${expected}: ${owner.refusal}`);
  }
  if (owner.version !== expected) {
    throw new Error(
      `[harper-lifecycle] harper version mismatch: ${HARPER_EXPECT_VERSION_ENV}=${expected}, resolved harper package is ${owner.version}`,
    );
  }
}

function harperBinPath(harperBinDir: string): string {
  const candidates = [
    join(harperBinDir, "node_modules", "harper", "dist", "bin", "harper.js"),
    join(harperBinDir, "node_modules", "@harperfast", "harper", "dist", "bin", "harper.js"),
    join(harperBinDir, "node_modules", "@harperfast", "harper-pro", "dist", "bin", "harper.js"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}

// External service mode: set HARPER_HTTP_URL (and optionally HARPER_OPS_URL) to
// skip the local spawn and connect to an already-running Harper instance (e.g. Docker).
//
// A suite that needs server behaviour configured by an environment variable (a
// raised rate limit, a trusted-proxy hop, fault injection) declares it through
// StartHarperOptions.serverEnv. For a local spawn the values are merged after
// `env`, before secret stripping and the helper's own overrides; in external
// mode a non-empty serverEnv is REFUSED, naming every variable (never its value)
// the external service must have been started with. Refusing rather than skipping is
// deliberate: a skipped security-relevant suite reads as green.
const HARPER_HTTP_URL = process.env.HARPER_HTTP_URL;
const HARPER_OPS_URL_ENV = process.env.HARPER_OPS_URL;
const HARPER_ADMIN_USER = process.env.HARPER_ADMIN_USER ?? "admin";
const HARPER_ADMIN_PASS = process.env.HARPER_ADMIN_PASS ?? "test123";

export interface HarperInstance {
  httpURL: string;
  opsURL: string;
  installDir: string;
  process: ChildProcess | null;
  admin: { username: string; password: string };
  external: boolean;
  /**
   * True when `startHarper` created `installDir` itself (mkdtemp), false
   * when the caller supplied it via `StartHarperOptions.installDir`.
   * `stopHarper` only ever removes a directory it created — a caller-owned
   * dir (e.g. one shared across two `startHarper()` calls for a downgrade
   * test) is the caller's to clean up.
   */
  ownsInstallDir: boolean;
  /** Internal: the leak-backstop registry entry, so stopHarper can deregister
   *  by identity. Absent for external instances, which own nothing. */
  __tracked?: { pid?: number; installDir?: string; owns: boolean };
  /**
   * Stdout+stderr captured for the process lifetime. Used by the ingest
   * throughput bench to prove Metal engagement (`ggml_metal_init` /
   * compute-buffer) rather than inferring it from throughput (flair#1436).
   * Empty string for external instances (no captured child).
   */
  getLog?: () => string;
}

interface HarperExit { code: number | null; signal: NodeJS.Signals | null }

/** Whether `port` binds on `host` right now. */
function bindsOn(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

// Keep pairs distinct within this process after their reservation sockets close.
const adjacentPortsHandedOut = new Set<number>();

/**
 * `[http, http - 1]`, the layout `flair init` uses. On macOS both ports come
 * from simultaneous OS allocations: macOS hands out ephemeral ports in
 * sequence, so a lower port taken only from a bind check can be the next
 * process's HTTP port (flair#3310). Linux hands `bind(0)` odd ports first, so
 * two allocations there are rarely adjacent; elsewhere the HTTP port comes
 * from the allocator and the port below it from a bind check. Probe loopback
 * and wildcard binds: on macOS a loopback bind can succeed beside a wildcard
 * listener.
 */
export async function getFreeAdjacentPorts(
  allocate = getFreePorts,
  canBind = bindsOn,
  handedOut = adjacentPortsHandedOut,
  platform: NodeJS.Platform = process.platform,
): Promise<[number, number]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    let http: number;
    if (platform === "darwin") {
      const pair = (await allocate(2)).sort((a, b) => a - b);
      if (pair[1] !== pair[0] + 1) continue;
      http = pair[1];
    } else {
      [http] = await allocate(1);
    }
    if (http <= 1024 || handedOut.has(http) || handedOut.has(http - 1)) continue;
    let free = true;
    for (const port of [http, http - 1]) {
      for (const host of ["127.0.0.1", "0.0.0.0", "::"]) {
        if (free && !(await canBind(port, host))) free = false;
      }
    }
    if (!free || handedOut.has(http) || handedOut.has(http - 1)) continue;
    handedOut.add(http);
    handedOut.add(http - 1);
    return [http, http - 1];
  }
  throw new Error("[harper-lifecycle] no free adjacent port pair (http, http - 1) in 20 attempts");
}

// Ask the OS for `count` distinct free TCP ports by listening on :0. All servers
// are held open together so the ports are guaranteed distinct, then closed. A
// tiny TOCTOU window remains before Harper rebinds them — the spawn-retry loop in
// startHarper covers any residual collision.
async function getFreePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () =>
      new Promise<Server>((resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve(srv));
      }),
    ),
  );
  const ports = servers.map(s => (s.address() as AddressInfo).port);
  await Promise.all(servers.map(s => new Promise<void>(r => s.close(() => r()))));
  return ports;
}

async function killProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill();
  await new Promise<void>(r => {
    proc.on("exit", () => r());
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} r(); }, 3000);
  });
  proc.removeAllListeners();
}

// Process exit can precede pipe closure; a grandchild may keep a pipe open.
export async function drainProcessOutput(proc: ChildProcess, timeoutMs = 2000): Promise<void> {
  const streams = [proc.stdout, proc.stderr].filter(stream =>
    stream && !stream.readableEnded && !stream.closed);
  if (!streams.length) return;
  await new Promise<void>(resolve => {
    let remaining = streams.length;
    const finish = () => {
      clearTimeout(timer);
      for (const stream of streams) stream?.off("close", onClose);
      resolve();
    };
    const onClose = () => { if (--remaining === 0) finish(); };
    const timer = setTimeout(finish, timeoutMs);
    for (const stream of streams) stream?.once("close", onClose);
  });
}

// ─── flair#2879: wait for exit unless the final shutdown bound expires ──────
//
// The installer may still be writing into the install tree when its timeout fires.
// Rejecting right after `kill()` can race the caller's cleanup with the writer.
// Send SIGTERM and wait up to `graceMs`; if exit is not observed, send SIGKILL
// and wait up to `graceMs` again. The final bound can expire before exit is observed.
type ExitWaitOutcome = "exited" | "timeout" | "error";

function waitForExitOutcome(child: ChildProcess, ms: number): Promise<ExitWaitOutcome> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve("exited");
  return new Promise<ExitWaitOutcome>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (outcome: ExitWaitOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      resolve(outcome);
    };
    const onExit = () => finish("exited");
    const onError = () => finish("error");
    timer = setTimeout(() => finish("timeout"), ms);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

/**
 * Wait for `child` to exit: resolve if it exits within `timeoutMs` (or fails to
 * spawn — a spawn error is terminal too). On timeout, send SIGTERM and wait up
 * to `graceMs`; if exit is not observed, send SIGKILL and wait up to `graceMs`
 * again. The final bound can expire before exit is observed; timeout errors name the pid.
 */
export async function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
  graceMs: number,
): Promise<void> {
  if (await waitForExitOutcome(child, timeoutMs) !== "timeout") return;
  const pid = child.pid ?? "(unknown)";
  try { child.kill("SIGTERM"); } catch { /* already gone */ }
  if (await waitForExitOutcome(child, graceMs) === "exited") {
    throw new Error(`child ${pid} did not exit within ${timeoutMs}ms (exited after SIGTERM)`);
  }
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  if (await waitForExitOutcome(child, graceMs) === "exited") {
    throw new Error(`child ${pid} did not exit within ${timeoutMs}ms (exited after SIGKILL)`);
  }
  throw new Error(
    `child ${pid} did not exit within ${timeoutMs}ms and was still running ${graceMs}ms after SIGKILL`,
  );
}

// ─── flair#1440: wait for the RocksDB LOCK, not just the process exit ────────
//
// Harper spawns detached child services (processManagement.js forks them with
// `detached: true`) that hold the database LOCK. `killProcess` above waits for
// the PARENT to exit, but the children outlive it by a beat — and the next
// `harper install` contends for the LOCK, not for the parent's exit. Exit is
// observable and insufficient: ~1-in-500 restarts lose that race and fail with
// "Resource temporarily unavailable" on <installDir>/database/*/LOCK.
//
// So a restart that keeps the install dir must wait for the LOCK to be free.
// The wait is BOUNDED and keys on the lock specifically: our own exiting
// children release it within a couple of seconds, while a genuinely-occupied
// database (a DIFFERENT live Harper) holds it indefinitely and is surfaced as
// a loud failure naming the lock — never retried into, never force-cleared.
const LOCK_WAIT_TIMEOUT_MS = 5_000;
const LOCK_POLL_INTERVAL_MS = 50;

/** RocksDB LOCK files under <installDir>/database/<db>/LOCK. */
function lockFilesUnder(installDir: string): string[] {
  const dbDir = join(installDir, "database");
  let dbs: string[];
  try { dbs = readdirSync(dbDir); } catch { return []; }
  return dbs
    .map((d) => join(dbDir, d, "LOCK"))
    .filter((p) => existsSync(p));
}

/** True when no process holds a POSIX (fcntl) record lock on `lockPath`.
 *
 *  RocksDB locks its LOCK file with fcntl(F_SETLK) — a POSIX record lock —
 *  NOT flock(2). A `flock -n` probe would therefore report "free" while the
 *  lock is actually held (the two are separate namespaces). We read
 *  /proc/locks (Linux) and match the file's device:inode against POSIX locks.
 *  Non-destructive: we only READ the lock table, never touch the LOCK file. */
function isLockFree(lockPath: string): boolean {
  const st = statSync(lockPath);
  const major = (st.dev >> 8) & 0xfff;
  const minor = (st.dev & 0xff) | ((st.dev >> 12) & 0xfff00);
  const needle = `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${st.ino} `;
  try {
    const locks = readFileSync("/proc/locks", "utf8");
    return !locks.split("\n").some((line) => line.includes("POSIX") && line.includes(needle));
  } catch {
    return false; // /proc/locks unreadable → assume held (fail safe)
  }
}

/** Wait (bounded) for every RocksDB LOCK under `installDir` to be released.
 *
 *  The probe reads /proc/locks, which is Linux-only. On any other platform the
 *  fcntl lock is UNVERIFIABLE — there is no /proc/locks to read. We must not
 *  silently assume "free" (that reintroduces the exact race this fix removes)
 *  nor assume "held" (that hard-fails every restart on the platform). So we
 *  fall back to the pre-change behaviour — wait for the process to exit, which
 *  `killProcess` already did — and LOG that the lock is unverifiable here. */
export async function waitForLocksFree(
  installDir: string,
  timeoutMs = LOCK_WAIT_TIMEOUT_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const locks = lockFilesUnder(installDir);
  if (locks.length === 0) return;
  if (platform !== "linux") {
    console.warn(
      `[harper-lifecycle] RocksDB lock unverifiable on ${platform} (no /proc/locks); ` +
        `falling back to exit-wait — the restart lock race is not mitigated on this platform.`,
    );
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (locks.every(isLockFree)) return;
    await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
  }
  const held = locks.filter((l) => !isLockFree(l));
  throw new Error(`Harper database lock still held after ${timeoutMs}ms: ${held.join(", ")}`);
}

/**
 * flair#1785 — the component dependency install is part of BOOT.
 *
 * Harper runs `installApplications()` when it loads a root component
 * (node_modules/harper/dist/server/loadRootComponents.js); per application it
 * SKIPS the install when the component dir already has `node_modules`, and
 * otherwise runs the package manager (`npm install --force`), fetching the
 * public registry. When that fails it logs the failure at error level and
 * THROWS
 *   `Failed to install dependencies for <name> using <via>. Exit code: <code>`
 * where <via> is the package manager (`npm default`, `pnpm`, …) or, for a
 * custom command, `custom install command: <cmd>`.
 * A failed install means the component never loaded, so its migrations never
 * ran — but Harper keeps serving /Health, so a harness that waits only on health
 * returns "started" and the real failure (the install) is buried in the log.
 * These helpers surface it so a boot failure is named, never a downstream
 * "absence of state" timeout.
 */
// flair#1797 (item 2b): this matches ALL FOUR of Harper's install-failure
// phrasings — the `npm default` site, named package managers, the
// `custom install command: <cmd>` site, and the `onFail === 'warn'` site
// (Application.js ~864). At the warn site a CONFIGURED package manager failed
// and Harper fell through to `npm install --force`, so the component MAY still
// install; the line carries the SAME text as the hard-failure site, so this
// regex cannot tell the two apart. We match it ON PURPOSE: the configured
// manager did fail before the fallback, which a harness should surface rather
// than swallow. No regex change — no narrower pattern can distinguish the
// sites without coupling the matcher to Harper's log presentation (a level tag
// / `Error:` prefix in some log configs), and the warn site is unreachable for
// flair's component today (it needs devEngines.packageManager.onFail === 'warn').
const COMPONENT_INSTALL_FAILURE_RE =
  /Failed to install dependencies for (\S+) using (.+?)\. Exit code: (\d+)/;

export interface ComponentInstallFailure {
  application: string;
  /** The package manager (`npm default`) or a custom install command. */
  via: string;
  status: number;
  line: string;
}

/** Harper's component-install-failure line, or null when the log has none. */
export function componentInstallFailure(log: string): ComponentInstallFailure | null {
  for (const line of String(log).split("\n")) {
    const m = line.match(COMPONENT_INSTALL_FAILURE_RE);
    if (m) return { application: m[1], via: m[2], status: Number(m[3]), line: line.trim() };
  }
  return null;
}

/** The named boot failure text, or null when the log shows no install failure. */
export function componentInstallFailureMessage(log: string): string | null {
  const f = componentInstallFailure(log);
  if (!f) return null;
  return (
    `Harper failed to install the '${f.application}' component's dependencies ` +
    `(${f.via}, Exit code: ${f.status}) — the component did not load, so the boot ` +
    `cycle never ran. This is the failure, not the absence of migration state. ${f.line}`
  );
}

/**
 * flair#1785 (addendum) — surface a component-install failure that a wait loop's
 * LAST iteration could not see.
 *
 * A polling loop that reads the log only at the START of each iteration never
 * reads a line Harper writes during the FINAL sleep, so the loop exits and
 * reports its generic "not ready"/absence outcome instead of the named deploy
 * failure. Call this as the final act before a wait loop's generic assertion:
 * it re-reads the log once more and throws the named failure if present, and is
 * a no-op otherwise. (Same shape as the final scan #1802 added to
 * `awaitMigrationStateFile`; the rows-wait in the provisioned-datadir fixture
 * uses it for the same reason.)
 */
export function throwIfComponentInstallFailed(log: string): void {
  const msg = componentInstallFailureMessage(log);
  if (msg) throw new Error(msg);
}

/** Strip ANSI CSI/SGR escape sequences (Harper colours its banner and log lines). */
function stripAnsiEscapes(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

/**
 * Index of the first line that looks like real log output rather than the
 * startup ASCII-art banner: the banner is art with no letters/digits, so the
 * first line carrying an alphanumeric is where the log proper begins.
 */
function firstLogLineIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (/[A-Za-z0-9]/.test(lines[i])) return i;
  }
  return lines.length;
}

/**
 * The last `maxLines` lines of a captured boot log, bounded for a failure dump.
 *
 * flair#1785 review N1: Harper's log opens with an ASCII-art banner (and carries
 * ANSI colour escapes throughout), which is most of a SHORT boot's line count —
 * so a plain tail spends the cap on the banner and buries the migration payload
 * past it. Strip ANSI and drop the leading banner block FIRST, then apply the
 * cap (still bounded).
 */
export function bootLogTail(log: string, maxLines: number): string {
  const lines = stripAnsiEscapes(String(log)).split("\n");
  const body = lines.slice(firstLogLineIndex(lines));
  if (maxLines <= 0 || body.length <= maxLines) return body.join("\n");
  return body.slice(body.length - maxLines).join("\n");
}

export interface BootLogRef {
  /** Label for the dump, e.g. "boot 1 (seed phase)". */
  label: string;
  /** The instance whose captured stdout/stderr to dump; skipped when absent. */
  inst?: HarperInstance | null;
}

/**
 * flair#1785 (review B2): the boot-log refs for a fixture with a boot 1 and an
 * OPTIONAL boot 2 — boot 1 always, boot 2 ONLY once it exists.
 *
 * Kept here rather than inline in the test so the "no phantom boot 2" property
 * is unit-testable: during a beforeAll failure (the guard, the rmSync, or boot
 * 2's own start) the caller's boot-2 slot is still boot 1, and passing it
 * unconditionally dumped boot 1 twice — the second block labelled "boot 2"
 * while carrying boot 1's ROOTPATH/port.
 */
export function bootLogRefs(
  boot1: HarperInstance | undefined,
  boot2: HarperInstance | undefined,
): BootLogRef[] {
  const refs: BootLogRef[] = [{ label: "boot 1 (seed phase)", inst: boot1 }];
  if (boot2) refs.push({ label: "boot 2 (provisioned)", inst: boot2 });
  return refs;
}

/**
 * flair#1785 (C) — a bounded, labelled dump of test-Harper boots' captured
 * stdout/stderr.
 *
 * `startHarper` keeps each child's output in memory and prints it only on a
 * STARTUP failure (the `waitForHealth`/`awaitStartup` error paths). Every other
 * failure — a setup throw, a failed assertion, a waiter timeout — reports the
 * symptom with none of the boot's own evidence. This formats the tails of one
 * or more boots, each prefixed with its label, ROOTPATH and HTTP port, so a
 * failing run carries them.
 *
 * This is a plain helper the failing path calls: nothing here runs on success,
 * and there is no global `afterEach`. A test that wants boot evidence on
 * failure keeps its instances and calls `dumpBootLogs(...)` from its failure
 * path (or wraps its bodies — see the provisioned-datadir fixture). Bounded to
 * the last `maxLines` (default 300) lines per boot.
 */
export function formatBootLogDump(
  boots: ReadonlyArray<BootLogRef>,
  opts: { maxLines?: number } = {},
): string {
  const maxLines = opts.maxLines ?? 300;
  const chunks: string[] = [];
  for (const b of boots) {
    const log = b.inst?.getLog?.() ?? "";
    if (!log) continue;
    const rootPath = b.inst?.installDir || "(external)";
    const http = b.inst?.httpURL ?? "(unknown)";
    chunks.push(
      `──── ${b.label} — ROOTPATH=${rootPath} http=${http} — last ${maxLines} lines ────\n` +
        bootLogTail(log, maxLines),
    );
  }
  return chunks.join("\n");
}

/** Print `formatBootLogDump` to stderr. No-op when every boot's log is empty. */
export function dumpBootLogs(boots: ReadonlyArray<BootLogRef>, opts?: { maxLines?: number }): void {
  const dump = formatBootLogDump(boots, opts);
  if (!dump) return;
  console.error(`\n=== flair#1785 captured boot logs ===\n${dump}\n=== end captured boot logs ===\n`);
}

/**
 * Wait for `statePath` to carry a parseable object with `entry`, failing FAST and
 * NAMED when the boot's component install failed (flair#1785): the install
 * failure is the REPORTED failure, never a 60-second absence-of-state timeout.
 * `getLog` is consulted on every tick.
 */
export async function awaitMigrationStateFile(opts: {
  statePath: string;
  entry: string;
  getLog?: () => string;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<Record<string, any>> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const pollMs = opts.pollMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // flair#1797 (item 2a): the install-failure scan runs BEFORE the state-file
    // read, deliberately. When a boot's log carries an install-failure phrasing,
    // a present-and-valid state.json must NOT win — the component never loaded,
    // so a file on disk is not evidence this boot's cycle ran. The rows-wait in
    // test/integration/migrations-provisioned-datadir.test.ts uses the same
    // precedence (scan the log first).
    const installFailure = opts.getLog ? componentInstallFailureMessage(opts.getLog()) : null;
    if (installFailure) throw new Error(installFailure);
    if (existsSync(opts.statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(opts.statePath, "utf-8")) as Record<string, any>;
        if (parsed?.[opts.entry]) return parsed;
      } catch {
        // partially-written file — keep waiting rather than failing
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  // flair#1797 (item 1): one final scan, AFTER the loop. The loop reads the log
  // only at the START of each iteration, so an install-failure line Harper
  // writes during the LAST sleep is never read — the loop exits and reports the
  // generic absence-of-state timeout instead of the named deploy failure. This
  // rescan makes the late-arriving failure the REPORTED error.
  const finalInstallFailure = opts.getLog ? componentInstallFailureMessage(opts.getLog()) : null;
  if (finalInstallFailure) throw new Error(finalInstallFailure);
  throw new Error(
    `no parseable ${opts.statePath} carrying a ${opts.entry} entry within ${Math.round(timeoutMs / 1000)}s`,
  );
}

async function waitForHealth(
  httpURL: string,
  phase: string,
  timeoutMs = HARPER_STARTUP_BUDGET_MS,
  // Optional probes into the spawned process. When Harper dies mid-startup, or
  // fails to bind its port, we want to fail fast and loud with its log instead
  // of blindly polling a dead port for the full timeout (the failure mode that
  // produced cryptic "did not respond within 60000ms" errors with zero output).
  getExited?: () => HarperExit | null,
  getLog?: () => string,
): Promise<void> {
  const url = `${httpURL}/health`;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let attempt = 0;
  console.log(`[harper-lifecycle] waitForHealth: polling ${url} (phase ${phase}, timeout ${timeoutMs}ms)`);
  while (Date.now() < deadline) {
    const exit = getExited?.();
    if (exit) {
      // A captured line shaped like Harper's startup diagnostic ("exited
      // before ready (..., phase loading components)") names the phase a
      // worker died in; prefer it to this poll's label, which only says which
      // port was being waited on.
      const captured = getLog?.() ?? "";
      throw new Error(
        `Harper exited (code=${exit.code} signal=${exit.signal}) while waiting for ${url} ` +
        `to become healthy (${Date.now() - startedAt}ms elapsed, stopped in phase: ${harperStartupPhase(captured) ?? phase}). ` +
        `Harper log:\n${captured || "(not captured)"}`,
      );
    }
    // Harper prints "successfully started" even when a port bind failed, so the
    // banner alone is not proof the HTTP port is listening — detect the bind
    // error explicitly and fail fast (retryable) instead of polling a dead port.
    const log = getLog?.() ?? "";
    if (BIND_ERROR_RE.test(log)) {
      throw new PortInUseError(
        `Harper failed to bind a port while waiting for ${url}. Harper log:\n${log}`,
      );
    }
    attempt++;
    const elapsed = Date.now() - startedAt;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      console.log(`[harper-lifecycle] waitForHealth: attempt ${attempt} → HTTP ${res.status} (${elapsed}ms elapsed)`);
      if (res.status > 0) {
        console.log(`[harper-lifecycle] waitForHealth: server alive after ${elapsed}ms`);
        return;
      }
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      console.log(`[harper-lifecycle] waitForHealth: attempt ${attempt} → error: ${msg} (${elapsed}ms elapsed)`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
  const exit = getExited?.();
  const captured = getLog?.() ?? "";
  const stoppedIn = harperStartupPhase(captured) ?? phase;
  const metalNote = metalLibraryLoadNote(captured);
  throw new Error(
    `Harper at ${httpURL} did not respond within ${timeoutMs}ms ` +
    `(${attempt} attempts, ${Date.now() - startedAt}ms elapsed, stopped in phase: ${stoppedIn}). ` +
    `Process ${exit ? `exited (code=${exit.code} signal=${exit.signal})` : "still alive"}. ` +
    (metalNote ? `Captured log: ${metalNote}. ` : "") +
    `Harper log:\n${captured || "(not captured)"}`,
  );
}

// Wait for Harper's startup banner. Resolves on the banner, rejects fast on
// process exit or a port-bind error (the latter as a retryable PortInUseError).
//
// Measured on harper 5.3.1 (flair#2568): "listening on" also matches the main
// thread's "Domain socket listening on <rootPath>/operations-server" line,
// logged BEFORE the HTTP worker loads components. So a component that crashes
// or stalls its worker passes this wait and fails in the readiness poll
// (`waitForFlairReady`), whose diagnostics carry the phase and elapsed time; this
// wait's own timeout fires only when Harper logs neither line.
function awaitStartup(proc: ChildProcess, getLog: () => string, getExited: () => HarperExit | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      cleanup();
      const log = getLog();
      const phase = harperStartupPhase(log) ?? "startup banner";
      reject(new Error(`Harper startup timed out after ${STARTUP_TIMEOUT_MS}ms (${Date.now() - startedAt}ms elapsed, stopped in phase: ${phase}). Log:\n${log}`));
    }, STARTUP_TIMEOUT_MS);

    const check = () => {
      const log = getLog();
      if (BIND_ERROR_RE.test(log)) {
        clearTimeout(timer);
        cleanup();
        reject(new PortInUseError(`Harper failed to bind a port during startup. Log:\n${log}`));
        return;
      }
      if (log.includes("successfully started") || log.includes("listening on")) {
        clearTimeout(timer);
        cleanup();
        resolve();
      }
    };
    const onError = (err: Error) => { clearTimeout(timer); cleanup(); reject(err); };
    const onExit = () => {
      clearTimeout(timer);
      cleanup();
      const exit = getExited();
      reject(new Error(`Harper exited during startup (code=${exit?.code} signal=${exit?.signal}). Log:\n${getLog()}`));
    };
    const cleanup = () => {
      proc.stdout?.off("data", check);
      proc.stderr?.off("data", check);
      proc.off("error", onError);
      proc.off("exit", onExit);
    };
    proc.stdout?.on("data", check);
    proc.stderr?.on("data", check);
    proc.on("error", onError);
    proc.on("exit", onExit);
  });
}

export interface StartHarperOptions {
  /**
   * Directory `harper run "."` treats as its component root (i.e. the spawn's
   * `cwd` — the "." argument resolves relative to it). Defaults to
   * `process.cwd()`, matching every existing call site (a bare Flair
   * checkout loading itself as the component).
   *
   * Set this to point Harper at a DIFFERENT component tree — e.g. an
   * npm-installed `@tpsdev-ai/flair` package directory — to spawn that
   * version's code instead of the current worktree's. See
   * test/compat/federation-mixed-version.test.ts.
   */
  cwd?: string;
  /**
   * Directory whose `node_modules/harper` provides the Harper
   * binary. Defaults to `cwd`. Split out from `cwd` because npm hoists
   * `harper` to the INSTALL ROOT, not into the nested
   * `node_modules/@tpsdev-ai/flair` component directory — so a caller
   * pointing `cwd` at an installed package's directory must pass the
   * install root here separately.
   */
  harperBinDir?: string;
  /**
   * Harper HTTP worker count (`THREADS_COUNT`). Defaults to `"1"` (every
   * existing call site). A real Linux install runs at least two workers, so a
   * cross-worker test (flair#1897) passes `threads: 2`; on darwin Harper forces
   * one worker regardless, so such a test must skip there.
   */
  threads?: number;
  multiWorkerUnsafe?: boolean;
  /**
   * Leave THREADS_DEBUG unset on the spawned Harper. By default the helper sets
   * it to "false" so the shared inspector port stays closed; a test that proves
   * another launch channel turns the debugger off opts out. With this set, an
   * inherited THREADS_DEBUG is deleted from the spawned environment unless the
   * caller's own `env` or `serverEnv` sets it.
   */
  omitThreadsDebugGuard?: boolean;
  /**
   * Raw YAML appended to the instance's `harperdb-config.yaml` AFTER `harper
   * install` writes it and BEFORE `harper run` boots (flair#1257 slice 3).
   * Lets a test declare TOP-LEVEL config blocks the installer doesn't write —
   * e.g. a `models.generative` entry pointing `backend:` at a stub module
   * (test/fixtures/stub-generative-backend.mjs) so execute-mode distillation
   * runs end-to-end against a deterministic in-process backend instead of
   * 503ing on "no backend configured". Caller supplies complete top-level
   * YAML; this helper only appends (it never merges), so the appended keys
   * must not already exist in the installer's file — the append fails loudly
   * if one does, rather than shipping a silently duplicated key.
   */
  appendRootConfigYaml?: string;
  /**
   * Test seam: how to decide whether the platform's listener-owner tool (`ss`
   * on Linux, `lsof` on macOS) is on PATH. Defaults to scanning PATH.
   */
  socketOwnerToolOnPath?: (file: string) => boolean;
  /**
   * Reuse this existing directory as ROOTPATH/HOME instead of `mkdtemp`-ing a
   * fresh one. Used by the downgrade-compat test (flair#637) to boot a
   * DIFFERENT Harper build against data a PRIOR `startHarper()` call already
   * wrote — i.e. "does N-1 boot against data touched by N" — without this
   * function silently handing back an empty temp dir instead.
   *
   * The `install` step still runs but is expected to no-op: Harper's own
   * installer (utility/install/installer.ts) checks for an existing
   * harperdb-config.yaml/hdb boot file in ROOTPATH and exits 0 immediately
   * if found, without touching anything — exactly what a real downgrade
   * does (start the old binary against existing data, no re-init). This
   * mirrors production; do not add a `skipInstall` escape hatch that a real
   * downgrade wouldn't have.
   *
   * When set, `startHarper` does NOT take ownership of the directory —
   * `stopHarper` will never remove it (see `HarperInstance.ownsInstallDir`).
   * The caller created it (directly or via a prior `startHarper()`) and is
   * responsible for cleaning it up.
   */
  installDir?: string;
  homeDir?: string;
  /** Environment overrides for this instance's child processes. */
  env?: Record<string, string>;
  /**
   * Server environment this suite needs the spawned Harper to run with — e.g.
   * `{ FLAIR_OAUTH_RATE_LIMIT: "1000" }` for a suite that sends more requests
   * than the default budget. Merged after `env`, over the inherited
   * environment, and before secret stripping (GITHUB_TOKEN and NPM_TOKEN are
   * removed even if declared) and the helper's own variables (ROOTPATH, HOME),
   * which take precedence. The merged environment feeds both the install and
   * run children; the HTTP and operations ports are replaced with the
   * generated ports for the run child only, so the install child keeps any
   * port values the merge carries.
   *
   * An entry whose value is `undefined` REMOVES that variable from the child's
   * environment: it is applied after `env`, so an inherited or `env` value is
   * dropped. Use it for a variable the suite needs absent, where an ambient
   * value on the runner would otherwise leak in.
   *
   * In external mode (`HARPER_HTTP_URL` set) a non-empty serverEnv is refused
   * with an error naming each variable the external service must have been
   * started with; an entry with an `undefined` value counts as non-empty. The
   * helper cannot change an already-running service's environment, and skipping
   * instead would leave a security-relevant suite looking green.
   */
  serverEnv?: Record<string, string | undefined>;
  /**
   * Node identity for this instance (Harper's NODE_HOSTNAME). Defaults to
   * 127.0.0.1. A replicated pair needs distinct identities so `add_node` can
   * name its peer.
   */
  nodeHostname?: string;
  /**
   * LOWER the readiness budget for this local spawn (default
   * `HARPER_STARTUP_BUDGET_MS`). Meant for tests of the readiness-failure
   * diagnostic itself (test/integration/harper-startup-failure-diagnostic-2568
   * .test.ts), which need a real stalled Harper to fail in seconds rather than
   * a minute. `startHarper` refuses a value that is not a positive number at
   * most `HARPER_STARTUP_BUDGET_MS` — UNLESS `raiseReadinessBudgetFor` supplies
   * a non-empty reason, in which case the ceiling becomes
   * `RAISED_READINESS_CAP_MS`.
   */
  readinessTimeoutMs?: number;
  /**
   * Explicit, narrow opt-in to raise `readinessTimeoutMs` above
   * `HARPER_STARTUP_BUDGET_MS`, up to `RAISED_READINESS_CAP_MS`. The value must
   * be a non-empty reason; an empty or whitespace-only string refuses. Above
   * `RAISED_READINESS_CAP_MS` `startHarper` still refuses. Without this field
   * the default rule is unchanged: `readinessTimeoutMs` may only lower the
   * budget to a positive value at most `HARPER_STARTUP_BUDGET_MS`, with the
   * same refusal message as before.
   */
  raiseReadinessBudgetFor?: string;
  /**
   * When false, skip the #1450 orphan-exit preload so a SIGKILL of this
   * parent leaves Harper alive (the #1372 reap-on-start known-answer).
   * Default true: production startHarper always injects the preload.
   */
  orphanExitPreload?: boolean;
  /**
   * Leave Harper's MQTT-over-WebSocket path ON for this instance. Default
   * false: like every production spawn, a test-Harper runs with MQTT fully off.
   * When true, this helper does not set `MQTT_WEBSOCKET`, so the instance keeps
   * Harper's installed default (`mqtt.webSocket: true`) in its own config file
   * — the state of an instance whose configuration nobody has changed — and an
   * operations-API `set_configuration` plus a worker restart can turn it off.
   * MQTT over WebSocket shares this instance's ephemeral HTTP port; the TCP and
   * TLS MQTT listeners (1883/8883, shared ports) stay off either way.
   */
  mqttWebSocket?: boolean;
  /**
   * Where the operations API binds. `127.0.0.1` (the default, as `flair init`
   * binds it) writes `OPERATIONSAPI_NETWORK_PORT` as `127.0.0.1:port`, the
   * shape a production spawn writes; `all-interfaces` writes the bare port,
   * which Harper binds on its wildcard. Either way the ops port is the HTTP
   * port minus one, as `flair init` lays it out, so a CLI pointed at `httpURL`
   * derives `opsURL`. Refused in external mode when given.
   */
  opsBindHost?: "127.0.0.1" | "all-interfaces";
  /**
   * `any-free-port` puts the operations API on a free port that need not be the
   * HTTP port minus one, for a test whose subject is an ops port the CLI cannot
   * derive; such a test names it to the CLI itself. Default: the HTTP port minus one.
   */
  opsPortLayout?: "http-minus-one" | "any-free-port";
}

export function applyMultiWorkerUnsafeSpawnOption(
  env: Record<string, string>,
  opts: Pick<StartHarperOptions, "threads" | "multiWorkerUnsafe">,
): void {
  if (opts.multiWorkerUnsafe === false) {
    delete env.FLAIR_MULTI_WORKER_UNSAFE;
  } else if ((opts.threads ?? 1) > 1) {
    env.FLAIR_MULTI_WORKER_UNSAFE = "1";
  }
}

/**
 * FLAIR_* variables the spawned Harper child may inherit from the caller's
 * shell. Every other FLAIR_* is dropped: a caller's FLAIR_RETRIEVAL_MODE,
 * FLAIR_RATE_LIMIT_*, FLAIR_PUBLIC, … must not change what a suite tests.
 * A suite that needs one declares it through `env` or `serverEnv`.
 */
const INHERITED_FLAIR_ALLOWLIST: ReadonlySet<string> = new Set([
  // The Harper child resolves its embedding model from this directory at boot;
  // the test lanes pre-download the model there and point CI's job env at it.
  "FLAIR_MODELS_DIR",
]);

/**
 * The inherited environment with the suite's declared overrides applied:
 * `env` first, then `serverEnv`; a `serverEnv` entry whose value is `undefined`
 * removes the variable. Secret stripping and the helper's own variables are
 * applied after this merge and take precedence over it.
 *
 * From `inherited`, FLAIR_* variables are dropped unless they are on
 * INHERITED_FLAIR_ALLOWLIST. Inherited non-allowlisted `FLAIR_*` variables are
 * removed before applying `env` and `serverEnv`; inherited `FLAIR_MODELS_DIR`
 * and non-`FLAIR_*` variables remain.
 */
export function buildHarperServerEnv(
  inherited: Record<string, string | undefined>,
  opts: Pick<StartHarperOptions, "env" | "serverEnv">,
): Record<string, string> {
  const filtered: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (!name.startsWith("FLAIR_") || INHERITED_FLAIR_ALLOWLIST.has(name)) filtered[name] = value;
  }
  const merged: Record<string, string | undefined> = { ...filtered, ...opts.env, ...opts.serverEnv };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(merged)) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Delete an inherited THREADS_DEBUG from the spawned environment when the
 * guard is omitted, unless the caller's explicit `env`/`serverEnv` sets it.
 * Without this, an ambient THREADS_DEBUG in the caller's shell reaches Harper
 * and can stand in for a launch channel that failed to pin it off.
 */
export function omitInheritedThreadsDebug(
  baseEnv: Record<string, string>,
  opts: Pick<StartHarperOptions, "env" | "serverEnv">,
): void {
  const setByCaller = (record: Record<string, string | undefined> | undefined): boolean =>
    record !== undefined && Object.prototype.hasOwnProperty.call(record, "THREADS_DEBUG") && record.THREADS_DEBUG !== undefined;
  if (!setByCaller(opts.env) && !setByCaller(opts.serverEnv)) delete baseEnv.THREADS_DEBUG;
}

export async function startHarper(opts: StartHarperOptions = {}): Promise<HarperInstance> {
  const raisingBudget = opts.raiseReadinessBudgetFor !== undefined;
  if (raisingBudget && opts.raiseReadinessBudgetFor!.trim().length === 0) {
    throw new Error(
      `startHarper: raiseReadinessBudgetFor refused — it needs a non-empty reason to raise the readiness budget ` +
      `above HARPER_STARTUP_BUDGET_MS = ${HARPER_STARTUP_BUDGET_MS}.`,
    );
  }
  if (
    opts.readinessTimeoutMs !== undefined &&
    !(
      Number.isFinite(opts.readinessTimeoutMs) &&
      opts.readinessTimeoutMs > 0 &&
      opts.readinessTimeoutMs <= (raisingBudget ? RAISED_READINESS_CAP_MS : HARPER_STARTUP_BUDGET_MS)
    )
  ) {
    throw new Error(
      raisingBudget
        ? `startHarper: readinessTimeoutMs ${opts.readinessTimeoutMs} refused — raiseReadinessBudgetFor allows at most ` +
          `RAISED_READINESS_CAP_MS = ${RAISED_READINESS_CAP_MS}.`
        : `startHarper: readinessTimeoutMs ${opts.readinessTimeoutMs} refused — it may only lower the readiness budget ` +
          `(a positive number at most HARPER_STARTUP_BUDGET_MS = ${HARPER_STARTUP_BUDGET_MS}).`,
    );
  }
  const cwd = opts.cwd ?? process.cwd();
  const harperBinDir = opts.harperBinDir ?? process.env[HARPER_BIN_DIR_ENV] ?? cwd;
  // One absolute path, resolved against this process's cwd: the version check
  // reads it and both spawns run it, though the spawns' cwd is `cwd`.
  const HARPER_BIN = resolvePath(harperBinPath(harperBinDir));
  assertHarperVersionExpectation(HARPER_BIN);

  // ── External mode: connect to Docker service ─────────────────────────────
  if (HARPER_HTTP_URL) {
    const serverEnv = opts.serverEnv ?? {};
    if (Object.keys(serverEnv).length > 0) {
      const required = Object.entries(serverEnv)
        // Names only: a declared value may be a fixture secret, and this message reaches the CI log.
        .map(([name, value]) => (value === undefined ? `${name} (removed)` : name))
        .join(", ");
      throw new Error(
        `[harper-lifecycle] refused serverEnv in external mode (HARPER_HTTP_URL is set): ` +
        `the external service must have been started with ${required}`,
      );
    }
    if (opts.multiWorkerUnsafe === false) {
      throw new Error("[harper-lifecycle] refused fixture requires local spawn; external HARPER_HTTP_URL cannot honor multiWorkerUnsafe: false");
    }
    if (opts.opsBindHost !== undefined) {
      throw new Error(`[harper-lifecycle] refused fixture requires local spawn; external HARPER_HTTP_URL cannot honor opsBindHost: ${opts.opsBindHost}`);
    }
    if (opts.opsPortLayout !== undefined) {
      throw new Error(`[harper-lifecycle] refused fixture requires local spawn; external HARPER_HTTP_URL cannot honor opsPortLayout: ${opts.opsPortLayout}`);
    }
    const httpURL = HARPER_HTTP_URL;
    const opsURL = HARPER_OPS_URL_ENV ?? httpURL.replace(/:(\d+)($|\/)/, (_, port, rest) => `:${Number(port) - 1}${rest}`);
    console.log(`[harper-lifecycle] external mode: httpURL=${httpURL} opsURL=${opsURL} user=${HARPER_ADMIN_USER}`);
    await waitForHealth(httpURL, "http readiness", HARPER_START_BUDGET_MS); // allow time for Docker install + start
    return {
      httpURL,
      opsURL,
      installDir: "",
      process: null,
      admin: { username: HARPER_ADMIN_USER, password: HARPER_ADMIN_PASS },
      external: true,
      ownsInstallDir: false,
      getLog: () => "",
    };
  }

  // ── Local mode: spawn Harper from node_modules ────────────────────────────
  // The HTTP-owner probe needs the platform's listener tool; fail before any
  // tree or process work rather than spending the readiness budget per start.
  assertSocketOwnerTool(process.platform, opts.socketOwnerToolOnPath);
  assertFlairDistFresh(cwd);
  // The supplied harperBinDir is held to the same check. The probe-app fixtures
  // set it to the Flair root they link, whose dist/ the app runs.
  if (opts.harperBinDir && opts.harperBinDir !== cwd) assertFlairDistFresh(opts.harperBinDir);
  const readinessTimeoutMs = opts.readinessTimeoutMs ?? HARPER_STARTUP_BUDGET_MS;
  const ownsInstallDir = !opts.installDir;
  // Boot sweep first: leftovers from SIGKILL / cancelled CI are not small,
  // and a handler cannot cover those exits (flair#1032).
  if (ownsInstallDir) sweepStaleHarperTrees();
  const installDir = opts.installDir ?? await mkdtemp(join(tmpdir(), "flair-test-"));
  // A2: overwrite the owner identity before install/spawn so a concurrent
  // sweep cannot see a dead previous owner + live hdb.pid on a re-adopted
  // caller-supplied tree. Overwrite, never merge. Also stamps mkdtemp trees.
  writeScratchOwnerStamp(installDir);
  // Track before install/spawn so a timeout or thrown install still reaps
  // the tree. stopHarper / the success-path return replace pid once we have it.
  const tracked: { pid?: number; installDir?: string; owns: boolean } = {
    installDir,
    owns: ownsInstallDir,
  };
  LIVE_INSTANCES.add(tracked);
  installExitHook();
  let started = false;

  // Deny-list: strip CI secrets from the inherited env so Harper's child
  // process (and any log dump on failure) doesn't leak them onto a public
  // CI runner (Sherlock review on #467).
  const parentEnv = buildHarperServerEnv(process.env as Record<string, string | undefined>, opts);
  delete parentEnv.GITHUB_TOKEN;
  delete parentEnv.NPM_TOKEN;

  const modelsDirRemoved =
    opts.serverEnv !== undefined &&
    Object.prototype.hasOwnProperty.call(opts.serverEnv, "FLAIR_MODELS_DIR") &&
    opts.serverEnv.FLAIR_MODELS_DIR === undefined;

  const baseEnv: Record<string, string> = {
    ...parentEnv,
    ROOTPATH: installDir,
    HOME: opts.homeDir ?? installDir,
    // Point the embeddings model dir at the repo-root models/ that CI / local
    // runs pre-download into (the FLAIR_MODELS_DIR override; see
    // resources/embeddings-provider.ts:resolveModelsDir). Without this, the fix's
    // new default — <ROOTPATH>/models, i.e. the fresh temp installDir — would
    // re-download the ~80MB model on every startHarper (HuggingFace 429-prone,
    // #463/#465). A pre-existing parent FLAIR_MODELS_DIR still wins, unless
    // the suite's `serverEnv` removed FLAIR_MODELS_DIR via `undefined`.
    ...(modelsDirRemoved ? {} : { FLAIR_MODELS_DIR: parentEnv.FLAIR_MODELS_DIR ?? join(process.cwd(), "models") }),
    DEFAULTS_MODE: "dev",
    HDB_ADMIN_USERNAME: "admin",
    HDB_ADMIN_PASSWORD: "test123",
    THREADS_COUNT: String(opts.threads ?? 1),
    NODE_HOSTNAME: opts.nodeHostname ?? "127.0.0.1", // IPv4 only — avoids bun uv_ip6_addr panic
    // Port audit (flair#1586): every listener a test-Harper can bind.
    //
    // HTTP / ops: ephemeral via HTTP_PORT + OPERATIONSAPI_NETWORK_PORT
    //   (allocated in the spawn loop below). DEFAULTS_MODE=dev already nulls
    //   http.securePort (9926) and operationsApi.network.securePort (9925)
    //   in applyInstallModeDefaults — those TLS listeners do not bind.
    // MQTT 1883/8883: Flair does not use MQTT. Harper binds TCP on
    //   mqtt.network.port AND TLS on mqtt.network.securePort whenever
    //   EITHER is truthy (`if (port || securePort)`). Null both, and turn
    //   off the WebSocket upgrade path.
    // Inspector 9229: DEFAULTS_MODE=dev persist threads.debug:true, and
    //   `harper dev` also sets DEV_MODE which opens the inspector on 9229
    //   even when threads.debug is false (threadServer.js
    //   `else if (process.env.DEV_MODE)`). Spawn `harper run` (no DEV_MODE)
    //   and re-assert THREADS_DEBUG=false so neither path binds.
    // Replication 9933: Harper only starts the replication listener when
    //   REPLICATION_URL is set. Test-Harpers never set it, so 9933 is not
    //   bound. No other defaultConfig.yaml port is a shared fixed listener.
    MQTT_NETWORK_PORT: "null",
    MQTT_NETWORK_SECUREPORT: "null",
    MQTT_WEBSOCKET: "false",
    ...(opts.omitThreadsDebugGuard ? {} : { THREADS_DEBUG: "false" }),
  };
  if (opts.omitThreadsDebugGuard) omitInheritedThreadsDebug(baseEnv, opts);
  // StartHarperOptions.mqttWebSocket: keep Harper's installed MQTT-over-
  // WebSocket default instead of forcing it off. The TCP/TLS ports stay null.
  if (opts.mqttWebSocket === true) delete baseEnv.MQTT_WEBSOCKET;
  applyMultiWorkerUnsafeSpawnOption(baseEnv, opts);
  // flair#1450: the child must exit when this process dies. The exit hook
  // above cannot cover SIGKILL of the harness (and we cannot install signal
  // handlers — federation-watch.test.ts SIGTERMs the runner as a fixture).
  // The preload runs IN the Harper process and exits on EPIPE / reparent.
  if (opts.orphanExitPreload !== false) applyOrphanExitPreload(baseEnv);

  // models (flair#504 Phase 1): no env var needed here anymore — the spawned
  // build's own dist/resources/embeddings-boot.js self-registers the backend
  // in-process at boot (flair#694 fixed the old HARPER_CONFIG mechanism,
  // which persisted a `models.embedding.default` block that an
  // older/downgraded build's boot would tear down to an invalid empty shell;
  // see that file's header). FLAIR_MODELS_DIR above still tells the
  // registration where to find/download the model. A baseline build that
  // predates flair#504 simply has no such file and skips registration —
  // exactly the pre-#504 degrade behavior.

  try {
  const install = spawn(NODE_BIN, [HARPER_BIN, "install"], { cwd, env: baseEnv });
  const installStartedAt = Date.now();
  let installOutput = "";
  install.stdout?.on("data", (d: Buffer) => installOutput += d.toString());
  install.stderr?.on("data", (d: Buffer) => installOutput += d.toString());
  let installSpawnError: Error | undefined;
  let installExitCode: number | null = null;
  install.on("error", (err) => { installSpawnError = err; });
  install.on("exit", (code) => { installExitCode = code; });

  try {
    await waitForChildExit(install, INSTALL_TIMEOUT_MS, INSTALL_STOP_GRACE_MS);
  } catch (err) {
    throw new Error(
      `Harper install did not exit within ${INSTALL_TIMEOUT_MS}ms ` +
      `(${Date.now() - installStartedAt}ms elapsed, step: harper install): ` +
      `${(err as Error).message}. Output so far:\n${installOutput}`,
    );
  }
  if (installSpawnError) throw installSpawnError;
  if (installExitCode !== 0) throw new Error(`Harper install exited ${installExitCode}: ${installOutput}`);
  console.log(`[harper-lifecycle] harper install exited 0 after ${Date.now() - installStartedAt}ms`);

  // Append caller-supplied top-level config blocks (see StartHarperOptions.
  // appendRootConfigYaml). Fail loudly on a top-level key collision — a
  // duplicated YAML key is resolved silently (last wins) by most parsers,
  // which is exactly the quiet misconfiguration this guard exists to prevent.
  if (opts.appendRootConfigYaml) {
    // harper 5.2's installer writes `harper-config.yaml` at ROOTPATH (older
    // versions used `harperdb-config.yaml` — probe both, fail loudly on
    // neither rather than appending to a file the boot won't read).
    const configPath = [join(installDir, "harper-config.yaml"), join(installDir, "harperdb-config.yaml")]
      .find((p) => existsSync(p));
    if (!configPath) {
      throw new Error(`appendRootConfigYaml: no harper-config.yaml/harperdb-config.yaml under ${installDir} after install`);
    }
    const existing = readFileSync(configPath, "utf-8");
    const topLevelKeys = [...opts.appendRootConfigYaml.matchAll(/^([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1]);
    for (const key of topLevelKeys) {
      if (new RegExp(`^${key}:`, "m").test(existing)) {
        throw new Error(`appendRootConfigYaml: top-level key '${key}' already exists in ${configPath}; appending would silently duplicate it`);
      }
    }
    appendFileSync(configPath, `\n${opts.appendRootConfigYaml.trimEnd()}\n`);
  }

  // Keep the install's database so a retry can put it back: a start that dies
  // mid-boot can leave a half-made one the next Harper refuses to open.
  const databaseDir = join(installDir, "database");
  const databaseCopyDir = join(installDir, "database-after-install");
  if (ownsInstallDir && existsSync(databaseDir)) cpSync(databaseDir, databaseCopyDir, { recursive: true });

  // Spawn `harper run` (not `dev`) with a fresh pair of OS-assigned free ports.
  // `harper dev` sets DEV_MODE and opens the Node inspector on 9229 even when
  // threads.debug is false — a live Flair holds that port (flair#1586).
  // A port can still collide between allocation and bind (TOCTOU, or a
  // lingering instance), and Harper reports "successfully started" even when
  // a bind failed — so we detect the bind error and retry with new ports.
  let lastErr: Error | undefined;
  for (let attempt = 1; attempt <= MAX_SPAWN_ATTEMPTS; attempt++) {
    const [httpPort, opsPort] = opts.opsPortLayout === "any-free-port" ? await getFreePorts(2) : await getFreeAdjacentPorts();
    const env: Record<string, string> = {
      ...baseEnv,
      OPERATIONSAPI_NETWORK_PORT: opts.opsBindHost === "all-interfaces" ? String(opsPort) : `127.0.0.1:${opsPort}`,
      // ops-nv9d slice 2: the HTTP bind is host-qualified (host:port), the same
      // shape a production spawn writes. Loopback so the ephemeral test-Harper
      // is reachable at the 127.0.0.1 URL this helper probes.
      HTTP_PORT: `127.0.0.1:${httpPort}`,
    };
    const httpURL = `http://127.0.0.1:${httpPort}`;
    const opsURL = `http://127.0.0.1:${opsPort}`;

    const proc = spawn(NODE_BIN, [HARPER_BIN, "run", "."], { cwd, env });

    // Capture Harper's output for the WHOLE lifetime of the process — not just
    // until the startup banner — so a crash that happens after "listening on"
    // (e.g. an intermittent llama.cpp model-load assert/OOM) stays visible.
    let log = "";
    let exited: HarperExit | null = null;
    proc.stdout?.on("data", (d: Buffer) => { log += d.toString(); });
    proc.stderr?.on("data", (d: Buffer) => { log += d.toString(); });
    proc.on("exit", (code, signal) => { exited = { code, signal }; });

    try {
      await awaitStartup(proc, () => log, () => exited);
      // The listener can answer before Flair loads. Share one deadline across
      // schema and route checks before callers seed rows.
      await waitForFlairReady({
        httpURL, opsURL, timeoutMs: readinessTimeoutMs,
        // threads > 1 with multiWorkerUnsafe false: Flair refuses non-exempt routes, including /HealthDetail, by design (flair#2059).
        acceptedRouteRefusal: opts.multiWorkerUnsafe === false && (opts.threads ?? 1) > 1 ? "multi_worker_unsupported" : undefined,
        checkHttpInstance: () => checkHttpPortOwner(httpPort, proc.pid!),
        getLog: () => log,
        getStartupPhase: () => harperStartupPhase(log),
        getTimeoutDetail: () => {
          const note = metalLibraryLoadNote(log);
          return `Process still alive. ${note ? `Captured log: ${note}. ` : ""}`;
        },
        checkProcess: (phase, elapsedMs) => {
          if (BIND_ERROR_RE.test(log)) throw new PortInUseError(`Harper failed to bind a port. Harper log:\n${log}`);
          if (exited) {
            throw new Error(
              `Harper exited (code=${exited.code} signal=${exited.signal}) while waiting for Flair ` +
              `(${elapsedMs}ms elapsed, stopped in phase: ${harperStartupPhase(log) ?? phase}). Harper log:\n${log}`,
            );
          }
        },
      });
      // pid is filled in now that spawn succeeded. The registry entry itself
      // was added before install so a thrown start still reaps the tree.
      tracked.pid = proc.pid;
      if (proc.pid) {
        writeScratchOwnerStamp(installDir, {
          harperPid: proc.pid,
          harperStartedAt: readProcessStartTimeMs(proc.pid) ?? undefined,
        });
      }
      started = true;
      return {
        httpURL, opsURL, installDir, process: proc,
        admin: { username: "admin", password: "test123" },
        external: false, ownsInstallDir,
        // Carried so stopHarper can deregister the exact entry rather than
        // searching by pid — a pid can be reused, an object identity cannot.
        __tracked: tracked,
        getLog: () => log,
      } as HarperInstance;
    } catch (err) {
      await killProcess(proc);
      if (process.env[HARPER_LOG_ARCHIVE_ENV]) {
        await drainProcessOutput(proc);
        await archiveHarperLogs(installDir, process.env[HARPER_LOG_ARCHIVE_ENV], log, `process-output-attempt-${attempt}.log`);
      }
      lastErr = err as Error;
      if (err instanceof PortInUseError && attempt < MAX_SPAWN_ATTEMPTS) {
        console.log(`[harper-lifecycle] port collision (attempt ${attempt}/${MAX_SPAWN_ATTEMPTS}), retrying with fresh ports: ${err.message}`);
        if (ownsInstallDir) {
          await waitForLocksFree(installDir);
          rmSync(databaseDir, { recursive: true, force: true });
          if (existsSync(databaseCopyDir)) cpSync(databaseCopyDir, databaseDir, { recursive: true });
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error("Harper failed to start");
  } catch (err) {
    LIVE_INSTANCES.delete(tracked);
    throw err;
  } finally {
    // Failure path: install/spawn threw. Success path sets `started` so the
    // tree stays — stopHarper / the exit hook own it from here.
    if (!started && ownsInstallDir) {
      try { rmSync(installDir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
    }
  }
}

export interface StopHarperOptions {
  /**
   * Kill the process but leave `installDir` on disk even if this instance
   * owns it. Used by the downgrade-compat test (flair#637) to stop the
   * CURRENT-build instance while preserving its data dir for a SECOND
   * `startHarper({ installDir })` call against a different build.
   */
  keepInstallDir?: boolean;
  /**
   * Override the stop deadline. Defaults to `HARPER_STOP_BUDGET_MS` minus a
   * margin, so in a hook that makes one stop (or runs its stops concurrently
   * through `stopHarpers`) a slow stop rejects with the named
   * `HarperStopTimeoutError` before that hook's `HARPER_STOP_BUDGET_MS`
   * expires — reported only if the hook lets the rejection propagate. Stops
   * awaited one after another start their deadlines one after another, so that
   * does not hold for them. Tests pass a short value to exercise the timeout
   * path.
   */
  timeoutMs?: number;
  /**
   * @internal Test hook to override log archiving in unit tests without fs mocks.
   */
  archiveLogs?: (installDir: string, destination: string | undefined, output?: string, outputFile?: string) => Promise<void>;
}

/**
 * Maximum time reserved out of `stopHarper`'s budget for removing a removable
 * `installDir`: removable directories get `min(5000, floor(budgetMs / 2))` ms
 * and kept directories get none. An overrunning log-archive copy can keep
 * running in the background.
 */
export const HARPER_STOP_REMOVE_RESERVE_MS = 5_000;

/**
 * Wait up to `timeoutMs` for a best-effort async diagnostic step. A step that
 * overruns the wait can keep running in the background; any rejection from
 * `work` is swallowed.
 */
async function runWithinBudget(work: Promise<void>, timeoutMs: number): Promise<void> {
  work.catch(() => {});
  if (timeoutMs <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Best-effort diagnostics only.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Raised when `stopHarper` overruns its budget, so a slow teardown reports as a
 * stop timeout naming the pid and the phase it stalled in.
 */
export class HarperStopTimeoutError extends Error {
  constructor(pid: number | undefined, phase: string, budgetMs: number) {
    super(`Harper stop did not finish within ${budgetMs}ms (pid ${pid ?? "(none)"}, phase: ${phase})`);
    this.name = "HarperStopTimeoutError";
  }
}

/**
 * Copy an instance's log directory into `destination` (HARPER_LOG_ARCHIVE_ENV)
 * before its root is removed. Best effort: a copy failure must not fail a stop.
 */
async function archiveHarperLogs(installDir: string, destination: string | undefined, output?: string, outputFile = "process-output.log"): Promise<void> {
  if (!destination) return;
  const source = join(installDir, "log");
  try {
    await mkdir(destination, { recursive: true });
    const target = join(destination, basename(installDir));
    if (existsSync(source)) await cp(source, target, { recursive: true, force: true });
    if (output) {
      await mkdir(target, { recursive: true });
      await writeFile(join(target, outputFile), output);
    }
  } catch {
    // Diagnostics only.
  }
}

export async function stopHarper(inst: HarperInstance, opts: StopHarperOptions = {}): Promise<void> {
  if (inst.external) return;

  const pid = inst.process?.pid;
  const budgetMs = opts.timeoutMs ?? HARPER_STOP_DEADLINE_MS;
  const deadlineAt = Date.now() + budgetMs;
  // The phase the stop is in when the budget expires — updated between awaits
  // so the timeout error names where it stalled, not just "stopHarper".
  let phase = "terminate";
  let timer: NodeJS.Timeout | undefined;

  const work = (async () => {
    // Deregister first: a clean stop must not leave the exit hook holding a stale
    // entry that would SIGKILL a reused pid later.
    if (inst.__tracked) LIVE_INSTANCES.delete(inst.__tracked);

    if (inst.process) await killProcess(inst.process);
    if (process.env[HARPER_LOG_ARCHIVE_ENV]) {
      phase = "drain process output";
      if (inst.process) await drainProcessOutput(inst.process);
    }
    // flair#1440: when the install dir is kept for reuse, wait for the RocksDB
    // LOCK to be released — not just for the process to exit. The next install
    // contends for the LOCK, and Harper's detached children release it a beat
    // after the parent exits.
    phase = "release database locks";
    const keepDir = !inst.ownsInstallDir || opts.keepInstallDir;
    if (inst.installDir && keepDir) {
      await waitForLocksFree(inst.installDir);
    }
    // Never remove a directory this instance didn't create (ownsInstallDir
    // false — the caller supplied it and owns its lifecycle), and never remove
    // one the caller explicitly asked to keep.
    phase = "archive logs";
    if (inst.installDir && inst.ownsInstallDir) {
      const archiveFn = opts.archiveLogs ?? archiveHarperLogs;
      const removeReserveMs = opts.keepInstallDir ? 0 : Math.min(HARPER_STOP_REMOVE_RESERVE_MS, Math.floor(budgetMs / 2));
      const archiveBudgetMs = Math.max(0, deadlineAt - Date.now() - removeReserveMs);
      if (archiveBudgetMs > 0) {
        await runWithinBudget(
          archiveFn(inst.installDir, process.env[HARPER_LOG_ARCHIVE_ENV], inst.getLog?.()),
          archiveBudgetMs,
        );
      }
    }
    phase = "remove install dir";
    if (inst.installDir && inst.ownsInstallDir && !opts.keepInstallDir) {
      await rm(inst.installDir, { recursive: true, force: true, maxRetries: 4 });
    }
  })();
  // The deadline bounds the CALLER's wait, not the work: when it wins the race
  // this rejects with the named error while the termination, lock wait or
  // removal it raced keeps running in the background (a real child can exit
  // after the rejection). A late failure from `work` is swallowed here rather
  // than surfacing as an unhandled rejection.
  work.catch(() => {});
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HarperStopTimeoutError(pid, phase, budgetMs)), budgetMs);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Stop several instances CONCURRENTLY and wait for every result (flair#2568).
 *
 * Awaited one after another, each `stopHarper` starts its deadline only when
 * the previous stop has finished, so a later slow stop can outlast the hook
 * before its own `HarperStopTimeoutError` exists — Bun then reports an
 * unnamed hook timeout. Run together, every deadline starts at once and the
 * whole set settles within one stop deadline — with the default deadline,
 * inside `HARPER_STOP_BUDGET_MS`. A caller that catches the result (a
 * best-effort teardown) still finishes in that time but discards the named
 * error.
 *
 * Every stop is awaited (allSettled), so one failure never abandons a
 * sibling's teardown. Failures are rethrown afterwards: one as itself (a
 * `HarperStopTimeoutError` stays named), several as an `AggregateError` whose
 * message carries each one. `null`/`undefined` entries (an instance a failed
 * `beforeAll` never assigned) are skipped.
 */
export async function stopHarpers(
  instances: ReadonlyArray<HarperInstance | null | undefined>,
  opts: StopHarperOptions = {},
): Promise<void> {
  const live = instances.filter((inst): inst is HarperInstance => inst != null);
  const results = await Promise.allSettled(live.map((inst) => stopHarper(inst, opts)));
  const failures = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const messages = failures.map((f) => (f instanceof Error ? `${f.name}: ${f.message}` : String(f)));
    throw new AggregateError(failures, `${failures.length} Harper stops failed: ${messages.join("; ")}`);
  }
}
