/**
 * doctor-http-listener-owner-row-3324.test.ts — flair#3324 slice 3a.
 *
 * Drives the REAL `flair doctor` action through its `bindCli` seam. Doctor's row, the listener decision, rendering and issue accounting are real; the other bindings, every fetch, the `npm`, `npx` and `lsof` stubs on PATH and the listener-table and TCP-probe seams are fixtures. One test binds the real `resolveExpectedHttpOwnerPid` through `bindDoctorCli` against a real hdb.pid and identity record.
 * Isolation: HOME and cwd are a scratch directory, PATH holds those three stubs
 * and a link to the host's start-time tool (`getconf` on Linux, `ps` on macOS),
 * and every fetch is answered in this file. The fixture birth times come from the
 * shared start-time reader, which needs that tool on PATH.
 */
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoctorCli } from "../../src/commands/doctor.ts";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.ts";
import { assessTreeDivergence, withRunningVersion, type TreeAssessment } from "../../src/lib/tree-divergence.ts";

const home = mkdtempSync(join(tmpdir(), "flair-3324-doctor-"));
const savedEnv = { ...process.env };
const savedCwd = process.cwd();
for (const key of Object.keys(process.env)) {
  if (/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.NO_COLOR = "1";
process.chdir(home);

/** The port doctor settles on before its HTTP listener-owner row. */
const FINAL = 19926;
const OWN = 4001;
const children: ChildProcess[] = [];

const bin = join(home, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
writeFileSync(join(bin, "npx"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
writeFileSync(join(bin, "lsof"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
// The fixture birth times are read with the shared start-time reader; with
// PATH restricted to the fixture bin directory it needs the host's start-time tool (getconf
// on Linux, ps on macOS) linked in.
if (process.platform === "linux") symlinkSync("/usr/bin/getconf", join(bin, "getconf"));
else if (process.platform === "darwin") symlinkSync("/bin/ps", join(bin, "ps"));
process.env.PATH = bin;

const dataDir = join(home, ".flair");
mkdirSync(dataDir, { recursive: true });

function liveProcess(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("fixture process has no pid");
  return child.pid;
}

/** Fixed port and synthetic own pid printed by the fixtures; a spawned pid must not collide with them. */
const reservedFixtureNumbers = [FINAL, OWN];
/** A fixture pid distinct from the printed port and synthetic own pid. */
function liveProcessOffFixtureIds(): number {
  for (let attempt = 0; attempt < 5; attempt++) {
    const pid = liveProcess();
    if (!reservedFixtureNumbers.includes(pid)) return pid;
  }
  throw new Error("fixture process pid matched a reserved fixture port or pid");
}

async function exitedProcess(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  if (child.pid === undefined) throw new Error("fixture process has no pid");
  const pid = child.pid;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
  return pid;
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

afterAll(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  process.chdir(savedCwd);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(home, { recursive: true, force: true });
});

const doctor = await import("../../src/commands/doctor.ts");
const owner = await import("../../src/lib/http-listener-owner.ts");

// Capture the expected-pid function that src/cli.ts's own module-level
// `bindDoctorCli` call supplies, so one test can run it unchanged.
const bindDoctor = doctor.bindCli;
let cliBoundResolve: DoctorCli["resolveExpectedHttpOwnerPid"] | null = null;
/** The fixture expected-pid function; any other function came from src/cli.ts. */
function fixtureResolve(): { kind: "verified"; pid: number } | { kind: "unverified"; reason: string } {
  return scenario.expected;
}
mock.module("../../src/commands/doctor.ts", () => ({
  ...doctor,
  bindCli: (b: DoctorCli) => {
    if (b.resolveExpectedHttpOwnerPid !== fixtureResolve) cliBoundResolve = b.resolveExpectedHttpOwnerPid;
    bindDoctor(b);
  },
}));
await import("../../src/cli.ts");

type FixStep = "launchd-repair" | "version-restart" | "install-tree-restart";
type FixState = {
  sockets: Array<{ port: number; pid: number; address: string; family: 4 | 6 }>;
  expected: { kind: "verified"; pid: number } | { kind: "unverified"; reason: string };
  /** Rewrite hdb.pid and the sidecar for this live pid: simulate a replacement that published a matching sidecar. */
  pidfile?: number;
  /** Rewrite hdb.pid only, leaving the sidecar in place. */
  pidfileOnly?: number;
};

type Scenario = {
  /** What the expected-pid binding answers. */
  expected: { kind: "verified"; pid: number } | { kind: "unverified"; reason: string };
  /** Sockets on the probed port. */
  sockets: Array<{ port: number; pid: number; address: string; family: 4 | 6 }>;
  connect: "refused" | "accepted" | "unverified";
  /** Answer /Health 2xx instead of the usual non-2xx. */
  healthy?: boolean;
  fix?: boolean;
  /** Report what --fix would do without running a fix step. */
  dryRun?: boolean;
  /** Write a sidecar naming the live hdb.pid process, with its real start time. */
  sidecar?: boolean;
  /** Use an already-spawned live fixture process as hdb.pid instead of spawning one. */
  livePid?: number;
  /** Use the real expected-pid function that src/cli.ts bound. */
  realBinding?: boolean;
  /** A --fix step that may change who holds the port. */
  fixStep?: FixStep;
  /** Several --fix steps, run in the order doctor reaches them. */
  fixSteps?: FixStep[];
  /** What the fixture reads answer once a step has run, one entry per step. */
  afterFix?: FixState | FixState[];
  /** The version restart records the call, applies the next queued state if present, then throws if requested. */
  versionRestartThrows?: boolean;
  /** The install-tree restart records the call, applies the next queued state if present, then throws if requested. */
  installTreeRestartThrows?: boolean;
  /** What the launchd repair answers: the result returned after applying any queued state. */
  launchdRepairOutcome?: "repaired" | "failed";
  /** The version this CLI reports, when it differs from the one /Health answers. */
  cliVersion?: string;
  /** The version /Health answers with. */
  healthVersion?: string;
  /** Make the listener-table seam return an unavailable read. */
  listenerUnavailable?: { reason: string; remedy: string };
  /** Put a directory at hdb.pid, so the path exists and every read of it fails. */
  pidfileDirectory?: boolean;
  /** Put a dangling symlink at hdb.pid (flair#3373). */
  pidfileDanglingSymlink?: boolean;
  /** Leave hdb.pid missing and throw this error from lstatSync(hdb.pid) (flair#3373). */
  pidfileLstatError?: Error;
  /** Exact hdb.pid contents instead of the live pid (flair#3373). */
  pidfileContent?: string;
  /** Make process.kill throw for this pid before any real call: an error with this errno code, or with none (flair#3373). */
  killError?: { pid: number; code?: string };
  /** Override /Health response status or simulate no HTTP response (flair#3373). */
  healthStatus?: number | "refused";
  /** Override listeningPidsOnPort return value or throw an Error in the injected test binding (production CLI catches errors and returns []). */
  listeningPids?: number[] | Error;
  /** Hook invoked when process.kill(pid, 0) is called, before the real call (flair#3373). */
  onKillProbe?: (pid: number) => void;
  /** The persisted httpBind doctor reads (flair#3481). */
  httpBind?: string;
};

let scenario: Scenario = { expected: { kind: "verified", pid: OWN }, sockets: [], connect: "refused" };
let listenerReads = 0;
let listeningPort: number | null = null;
let connectCalls = 0;
let repairCalls = 0;
let restartCalls = 0;
let versionRestartCalls = 0;
let treeRestarted = false;
let launchdRepaired = false;
let afterFixQueue: FixState[] = [];
/** Listener reads and fix-step calls in the order doctor makes them. */
let events: string[] = [];

function fixSteps(): FixStep[] {
  return scenario.fixSteps ?? (scenario.fixStep === undefined ? [] : [scenario.fixStep]);
}

function applyAfterFix(): void {
  const next = afterFixQueue.shift();
  if (next === undefined) return;
  scenario.sockets = next.sockets;
  scenario.expected = next.expected;
  if (next.pidfileOnly !== undefined) {
    writeFileSync(join(dataDir, "hdb.pid"), `${next.pidfileOnly}\n`);
  }
  if (next.pidfile !== undefined) {
    const startTimeMs = readProcessStartTimeMs(next.pidfile);
    if (startTimeMs === null) throw new Error("fixture after-fix process has no readable start time");
    writeFileSync(join(dataDir, "hdb.pid"), `${next.pidfile}\n`);
    writeFileSync(join(dataDir, "flair-daemon.json"), JSON.stringify({
      pid: next.pidfile,
      startTimeMs,
      port: FINAL,
      flairVersion: "0.0.0-fixture",
    }));
  }
}

// The version restart spawns `${process.argv[0]} ${process.argv[1]} restart --port ${effectivePort}`.
// Replace only execSync so that spawn runs the fixture child processes; the
// fixture restart records the call, consumes the next fixture state if present, and throws when configured.
const actualChildProcess = await import("node:child_process");
mock.module("node:child_process", () => ({
  ...actualChildProcess,
  execSync: (command: string) => {
    if (/\brestart\b/.test(command)) {
      versionRestartCalls++;
      events.push("version-restart");
      applyAfterFix();
      if (scenario.versionRestartThrows) throw new Error("fixture restart failure");
    }
    return "";
  },
}));

const NEW_TREE = "/u/lib/node_modules/@tpsdev-ai/flair";
const OLD_TREE = "/u/old/lib/node_modules/@tpsdev-ai/flair";
function treeAssessment(state: "diverged" | "same"): TreeAssessment {
  const dir = state === "same" ? NEW_TREE : OLD_TREE;
  return withRunningVersion(
    assessTreeDivergence({
      cli: { dir: NEW_TREE, version: "0.61.0" },
      serving: {
        kind: "proven",
        dir,
        version: "0.61.0",
        pid: 4242,
        manager: "launchd",
        unitName: "ai.tpsdev.flair.fixture3378",
        unitPath: join(home, "Library", "LaunchAgents", "ai.tpsdev.flair.fixture3378.plist"),
        unitNodeBin: null,
        unitTree: dir,
        dropInPaths: [],
      },
      currentNodeBin: "/n",
      samePath: (a, b) => a === b,
    }),
    "0.61.0",
  );
}

function bindings(): DoctorCli {
  return {
    api: async () => [],
    assessInstallTree: () => treeAssessment(fixSteps().includes("install-tree-restart") && !treeRestarted ? "diverged" : "same"),
    checkAgentRegistered: async () => ({ state: "unknown", detail: "fixture" }),
    classifyOpsSocketPosture: () => ({ flagged: false }),
    configPath: () => join(dataDir, "config.yml"),
    defaultDataDir: () => dataDir,
    flairPackageDir: () => join(home, "pkg"),
    listeningPidsOnPort: (port: number) => {
      listeningPort = port;
      if (scenario.listeningPids instanceof Error) throw scenario.listeningPids;
      return scenario.listeningPids ?? [];
    },
    persistDefaultInstallCoordinates: () => {},
    planLaunchdRepairFor: () => fixSteps().includes("launchd-repair")
      ? { plan: { kind: "adopt", detail: "fixture: direct-spawned instance" }, config: null }
      : { plan: { kind: "no-op", reason: "already-managed", detail: "fixture" }, config: null },
    probeFlairReachable: async () => false,
    readHarperConfig: () => null,
    readHttpBindFromConfig: () => scenario.httpBind ?? null,
    readPortFromConfig: () => FINAL,
    relativeTime: () => "now",
    repairLaunchdManagement: async () => {
      repairCalls++;
      events.push("repair");
      if (!fixSteps().includes("launchd-repair") || launchdRepaired) {
        return { kind: "no-op", reason: "already-managed", detail: "fixture: launchd already manages this instance" };
      }
      launchdRepaired = true;
      applyAfterFix();
      if (scenario.launchdRepairOutcome === "failed") {
        return { kind: "failed", detail: "fixture: could not adopt the instance into launchd", remedy: ["fixture: check launchd"] };
      }
      return { kind: "repaired", detail: "fixture: adopted the instance into launchd" };
    },
    repointMainServiceUnit: () => ({ kind: "repointed", detail: "fixture: re-pointed the unit" }),
    resolveExpectedHttpOwnerPid: fixtureResolve,
    resolveHttpPort: () => FINAL,
    verifyDoctorRosterInstance: async () => ({ kind: "not-run", reason: "fixture: no credential", remedy: "fixture remedy" }),
    restartFlair: async () => {
      restartCalls++;
      events.push("restart");
      treeRestarted = true;
      applyAfterFix();
      if (scenario.installTreeRestartThrows) throw new Error("fixture restart failure");
    },
    resolveOpsPort: () => 0,
    verifyAuditLog: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    verifySemanticSearch: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    __pkgVersion: scenario.cliVersion ?? "0.0.0",
  } as DoctorCli;
}

async function runDoctor(s: Scenario): Promise<{ output: string; exit: number | undefined; killTargets: unknown[] }> {
  scenario = s;
  afterFixQueue = Array.isArray(s.afterFix) ? [...s.afterFix] : s.afterFix === undefined ? [] : [s.afterFix];
  const live = s.livePid ?? liveProcess();
  rmSync(join(dataDir, "hdb.pid"), { recursive: true, force: true });
  if (s.pidfileDirectory) mkdirSync(join(dataDir, "hdb.pid"));
  else if (s.pidfileDanglingSymlink) symlinkSync(join(dataDir, "missing-pid-target"), join(dataDir, "hdb.pid"));
  else if (s.pidfileLstatError) { /* leave hdb.pid missing so readFileSync fails with ENOENT */ }
  else if (s.pidfileContent !== undefined) writeFileSync(join(dataDir, "hdb.pid"), s.pidfileContent);
  else writeFileSync(join(dataDir, "hdb.pid"), `${live}\n`);
  if (s.sidecar) {
    const startTimeMs = readProcessStartTimeMs(live);
    if (startTimeMs === null) throw new Error("fixture process has no readable start time");
    writeFileSync(join(dataDir, "flair-daemon.json"), JSON.stringify({
      pid: live,
      startTimeMs,
      port: FINAL,
      flairVersion: "0.0.0-fixture",
    }));
  } else {
    rmSync(join(dataDir, "flair-daemon.json"), { force: true });
  }
  listenerReads = 0;
  listeningPort = null;
  connectCalls = 0;
  repairCalls = 0;
  restartCalls = 0;
  versionRestartCalls = 0;
  events = [];
  treeRestarted = false;
  launchdRepaired = false;
  owner.setHttpListenerOwnerReadForTests(() => {
    listenerReads++;
    events.push("read");
    return s.listenerUnavailable
      ? { kind: "unavailable", reason: s.listenerUnavailable.reason, remedy: s.listenerUnavailable.remedy }
      : { kind: "sockets", sockets: s.sockets };
  });
  owner.setHttpListenerOwnerConnectForTests(async () => {
    connectCalls++;
    return s.connect;
  });
  doctor.setDoctorPidLstatForTests(
    s.pidfileLstatError
      ? (p) => {
          if (p === join(dataDir, "hdb.pid")) throw s.pidfileLstatError;
          return lstatSync(p);
        }
      : null,
  );
  const lines: string[] = [];
  let exit: number | undefined;
  // Every pid doctor passes to process.kill, recorded before the real call (flair#3373).
  const killTargets: unknown[] = [];
  const realKill = process.kill.bind(process);
  const spies = [
    spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      killTargets.push(pid);
      if (signal === 0) s.onKillProbe?.(pid);
      if (s.killError && pid === s.killError.pid) {
        const { code } = s.killError;
        throw code === undefined ? new Error("kill failed") : Object.assign(new Error(`kill ${code}`), { code });
      }
      return realKill(pid, signal);
    }) as typeof process.kill),
    spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/Health") {
        if (s.healthStatus === "refused") {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" });
        }
        if (typeof s.healthStatus === "number") {
          return new Response("status override", { status: s.healthStatus });
        }
        return s.healthy
          ? Response.json({ ok: true, version: s.healthVersion ?? "0.0.0", searchReady: true, buildCommit: null, capabilities: [] })
          : new Response("unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch),
    spyOn(process, "exit").mockImplementation(((code?: number) => {
      exit = code;
      throw new Error("fixture exit");
    }) as typeof process.exit),
  ];
  const { Command } = await import("commander");
  const program = new Command();
  if (s.realBinding) {
    if (cliBoundResolve === null) throw new Error("src/cli.ts did not bind resolveExpectedHttpOwnerPid");
    doctor.bindCli({ ...bindings(), resolveExpectedHttpOwnerPid: cliBoundResolve });
  } else {
    doctor.bindCli(bindings());
  }
  doctor.register(program);
  const argv = ["node", "flair", "doctor", "--port", String(FINAL)];
  if (s.fix) argv.push("--fix");
  if (s.dryRun) argv.push("--dry-run");
  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "fixture exit") throw error;
  } finally {
    for (const spy of spies) spy.mockRestore();
    owner.setHttpListenerOwnerReadForTests(null);
    owner.setHttpListenerOwnerConnectForTests(null);
    doctor.setDoctorPidLstatForTests(null);
  }
  return { output: lines.join("\n"), exit, killTargets };
}

function issueCount(output: string): number {
  const match = output.match(/(\d+) issues? found/);
  if (match === null) throw new Error(`no issue summary in output:\n${output}`);
  return Number(match[1]);
}

const ownSocket = { port: FINAL, pid: OWN, address: "127.0.0.1", family: 4 as const };

describe("flair#3324 — doctor reports the HTTP listener owner", () => {
  test("a sole own pid is a PASS row on the final port, even when /Health is non-2xx", async () => {
    const r = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    expect(r.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    expect(r.output).toContain("Harper process alive");
    expect(r.output).not.toContain("HTTP listener owner: could not verify");
  }, 120_000);

  test("a foreign holder is a FAIL row naming the port, pid, command and remedy, counted once", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const deadPid = await exitedProcess();
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [
        { port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 },
        { port: FINAL, pid: deadPid, address: "127.0.0.1", family: 4 },
      ],
      connect: "refused",
    });
    expect(r.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    expect(r.output).toContain(`process ${deadPid} (command unavailable)`);
    expect(r.output).not.toContain(`process ${foreignPid} (command unavailable)`);
    expect(r.output).toContain("Stop that process or choose another port, then run 'flair restart'.");
    expect(issueCount(r.output)).toBe(issueCount(pass.output) + 1);
  }, 120_000);

  test("own plus a foreign listener is a WARN naming the foreign socket, not an issue", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket, { port: FINAL, pid: foreignPid, address: "0.0.0.0", family: 4 }],
      connect: "refused",
    });
    expect(r.output).toContain(`⚠ HTTP listener owner: this instance's Harper (pid ${OWN}) shares port ${FINAL} with process ${foreignPid} at 0.0.0.0:${FINAL}`);
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("an unverified identity is a WARN row with its reason and no listener-table read", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "unverified", reason: "SENTINEL-3324-identity" },
      sockets: [],
      connect: "unverified",
      listenerUnavailable: { reason: "SENTINEL-3324-reader", remedy: "SENTINEL-3324-remedy" },
    });
    expect(r.output).toContain("⚠ HTTP listener owner: could not verify");
    expect(r.output).toContain("SENTINEL-3324-identity");
    expect(r.output).not.toContain("SENTINEL-3324-reader");
    expect(r.output).not.toContain("SENTINEL-3324-remedy");
    expect(listenerReads).toBe(0);
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("a verified pid, no socket and an unverified probe is a WARN row with the verdict's remedy", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [], connect: "unverified" });
    expect(r.output).toContain("⚠ HTTP listener owner: could not verify");
    expect(r.output).toContain(`the TCP probe to 127.0.0.1:${FINAL} timed out or failed before the endpoint answered`);
    expect(r.output).toContain("Fix: Check");
    expect(connectCalls).toBeGreaterThan(0);
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("a verified pid and an unreadable listener table is a WARN row with the reader's remedy", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [],
      connect: "refused",
      listenerUnavailable: { reason: "SENTINEL-3324-reader", remedy: "SENTINEL-3324-remedy" },
    });
    expect(r.output).toContain("⚠ HTTP listener owner: could not verify");
    expect(r.output).toContain("SENTINEL-3324-reader");
    expect(r.output).toContain("Fix: SENTINEL-3324-remedy");
    expect(listenerReads).toBe(1);
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("a verified pid, no socket and an accepted connection is a WARN row with the attribution reason", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [], connect: "accepted" });
    expect(r.output).toContain("⚠ HTTP listener owner: could not verify");
    expect(r.output).toContain(`a TCP connection to HTTP port ${FINAL} succeeded, but no listening process could be attributed to it`);
    expect(r.output).toContain("Fix: Run this command");
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("a missing listener after a 2xx /Health is a WARN row and not an issue", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused", healthy: true });
    const r = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [], connect: "refused", healthy: true });
    expect(r.output).toContain(`⚠ HTTP listener owner: nothing is listening on HTTP port ${FINAL}`);
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
  }, 120_000);

  test("the real product binding resolves the live hdb.pid and sidecar and the row names it", async () => {
    const live = liveProcess();
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [{ port: FINAL, pid: live, address: "127.0.0.1", family: 4 }],
      connect: "refused",
      sidecar: true,
      livePid: live,
      realBinding: true,
    });
    expect(r.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${live}) owns port ${FINAL}`);
  }, 120_000);

  test("a foreign holder gets no --fix credit", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 }],
      connect: "refused",
      healthy: true,
      fix: true,
    });
    expect(r.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    expect(r.output).toContain("0 fixed");
  }, 120_000);

  test("an unreadable hdb.pid is a warning and doctor runs its remaining checks", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      realBinding: true,
      fix: true,
      pidfileDirectory: true,
    });
    expect(r.output).toContain(`⚠ PID file could not be read: ${pidPath} (EISDIR) — skipping`);
    expect(r.output).not.toContain("PID file does not hold a process id");
    expect(r.output).not.toContain("Harper is not running");
    expect(r.output).not.toContain("Attempting restart");
    expect(r.output).toContain("PID state unknown");
    expect(statSync(pidPath).isDirectory()).toBe(true);
    expect(r.output).toContain("HTTP listener owner:");
    expect(r.output).not.toContain(`HTTP listener owner: this instance's Harper`);
    expect(r.output).not.toContain("Stale PID file");
    expect(r.output).toMatch(/\d+ issues? found/);
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  test("with Harper answering, an unreadable hdb.pid prints no PID file row", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      realBinding: true,
      fix: true,
      pidfileDirectory: true,
    });
    expect(r.output).toContain(`⚠ PID file could not be read: ${pidPath} (EISDIR) — skipping`);
    expect(r.output.split(`PID file could not be read: ${pidPath}`)).toHaveLength(2);
    expect(statSync(pidPath).isDirectory()).toBe(true);
    expect(r.output).not.toContain(`PID file: ${pidPath} (process`);
    expect(r.output).not.toContain("Stale PID file");
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  test.skipIf(process.platform === "win32")("a dangling symlink at hdb.pid warns without a step 1 restart", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: "refused",
      realBinding: true,
      fix: true,
      pidfileDanglingSymlink: true,
    });
    expect(r.output).toContain(`⚠ PID file could not be read: ${pidPath} (ENOENT (symlink observed)) — skipping`);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned no HTTP response`);
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  test("unreadable hdb.pid reports lstat failed when read fails with ENOENT and lstatSync throws without a code", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: "refused",
      realBinding: true,
      fix: true,
      pidfileLstatError: new Error("stat failed"),
    });
    expect(r.output).toContain(`⚠ PID file could not be read: ${pidPath} (lstat failed) — skipping`);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned no HTTP response`);
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  // flair#3373: Number("") is 0, and process.kill(0, 0) probes doctor's own
  // process group, so an empty or "0" hdb.pid used to print a green row.
  for (const [label, content] of [
    ["an empty", ""],
    ["a \"0\"", "0\n"],
    ["a non-numeric", "abc\n"],
    ["a hexadecimal", "0x10\n"],
    ["an exponent", "1e3\n"],
    ["a negative", "-1\n"],
    ["an out-of-range", "2147483648\n"],
  ] as const) {
    test(`with Harper answering, ${label} hdb.pid is a warning and prints no PID file row`, async () => {
      const pidPath = join(dataDir, "hdb.pid");
      const r = await runDoctor({
        expected: { kind: "verified", pid: OWN },
        sockets: [ownSocket],
        connect: "refused",
        healthy: true,
        realBinding: true,
        fix: true,
        pidfileContent: content,
      });
      expect(r.output).toContain(`⚠ PID file does not hold a process id: ${pidPath} — skipping`);
      expect(r.output).not.toContain(`PID file: ${pidPath} (process`);
      expect(r.output).not.toContain("Stale PID file");
      expect(existsSync(pidPath)).toBe(true);
      expect(r.killTargets.filter((pid) => typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)).toEqual([]);
    }, 120_000);
  }

  test("with Harper answering, a live pid in hdb.pid is a PID file row naming it", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const live = liveProcess();
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      realBinding: true,
      livePid: live,
    });
    expect(r.output).toContain(`PID file: ${pidPath} (process ${live} is alive)`);
    expect(r.output).not.toContain("PID file does not hold a process id");
    expect(r.output).not.toContain("Stale PID file");
  }, 120_000);

  test("a dead pid in hdb.pid is a stale PID file and --fix removes it", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const dead = await exitedProcess();
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      fix: true,
      pidfileContent: `${dead}\n`,
    });
    expect(r.output).toContain(`Stale PID file: ${pidPath} (process ${dead} is dead)`);
    expect(r.output).toContain("Removed stale PID file");
    expect(existsSync(pidPath)).toBe(false);
  }, 120_000);

  test("step 5 skips removal when its reread sees a different PID", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const dead = await exitedProcess();
    const replacement = liveProcess();
    let probes = 0;
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      fix: true,
      pidfileContent: `${dead}\n`,
      onKillProbe: (pid) => {
        if (pid === dead) {
          probes++;
          if (probes === 2) writeFileSync(pidPath, `${replacement}\n`);
        }
      },
    });
    expect(probes).toBe(2);
    expect(r.output).toContain("Skipped removing PID file (could not be confirmed unchanged)");
    expect(r.output).not.toContain("Removed stale PID file");
    expect(existsSync(pidPath)).toBe(true);
    expect(readFileSync(pidPath, "utf8").trim()).toBe(String(replacement));
  }, 120_000);

  test("step 5 skips removal when hdb.pid disappears during the second liveness probe", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const dead = await exitedProcess();
    let probes = 0;
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      fix: true,
      pidfileContent: `${dead}\n`,
      onKillProbe: (pid) => {
        if (pid === dead) {
          probes++;
          if (probes === 2) rmSync(pidPath, { force: true });
        }
      },
    });
    expect(probes).toBe(2);
    expect(r.output).toContain("Skipped removing PID file (could not be confirmed unchanged)");
    expect(r.output).not.toContain("Removed stale PID file");
    expect(existsSync(pidPath)).toBe(false);
  }, 120_000);

  test("step 5 reports an hdb.pid that became unreadable after step 1", async () => {
    const pidPath = join(dataDir, "hdb.pid");
    const dead = await exitedProcess();
    let probes = 0;
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthy: true,
      fix: true,
      pidfileContent: `${dead}\n`,
      onKillProbe: (pid) => {
        if (pid !== dead) return;
        probes++;
        rmSync(pidPath);
        mkdirSync(pidPath);
      },
    });
    expect(probes).toBe(1);
    expect(r.output.split(`PID file could not be read: ${pidPath} (EISDIR)`)).toHaveLength(2);
    expect(r.output).not.toContain("Stale PID file");
    expect(statSync(pidPath).isDirectory()).toBe(true);
  }, 120_000);

  test("unreadable hdb.pid reports no HTTP response and no listener found separately", async () => {
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: "refused",
      realBinding: true,
      pidfileDirectory: true,
    });
    expect(listeningPort).toBe(FINAL);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned no HTTP response (no listener found)`);
    expect(r.output).not.toContain("kill ");
  }, 120_000);

  test("unreadable hdb.pid reports HTTP 404 status when /Health returns 404", async () => {
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: 404,
      realBinding: true,
      pidfileDirectory: true,
    });
    expect(listeningPort).toBe(FINAL);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned HTTP 404 (no listener found)`);
    expect(r.output).toContain(`inspect what is holding port ${FINAL} before stopping it, then run flair restart`);
  }, 120_000);

  test("unreadable hdb.pid reports plain HTTP 503 status when /Health returns unrecognized 503", async () => {
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: 503,
      realBinding: true,
      pidfileDirectory: true,
    });
    expect(listeningPort).toBe(FINAL);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned HTTP 503 (no listener found)`);
    expect(r.output).toContain(`inspect what is holding port ${FINAL} before stopping it, then run flair restart`);
  }, 120_000);

  test("unreadable hdb.pid reports listener lookup error when injected port lookup throws", async () => {
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: "refused",
      listeningPids: new Error("lsof/ss unavailable"),
      realBinding: true,
      fix: true,
      pidfileDirectory: true,
    });
    expect(listeningPort).toBe(FINAL);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned no HTTP response (listener lookup unavailable)`);
    expect(r.output).not.toContain("no listener found");
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  test("unreadable hdb.pid with occupied port suggests inspecting the holder before stopping it", async () => {
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      healthStatus: "refused",
      listeningPids: [4242],
      realBinding: true,
      fix: true,
      pidfileDirectory: true,
    });
    expect(listeningPort).toBe(FINAL);
    expect(r.output).toContain(`PID state unknown; probe starting at port ${FINAL} returned no HTTP response (port occupied by PID 4242)`);
    expect(r.output).toContain(`inspect PID 4242 on port ${FINAL} before stopping it, then run flair restart`);
    expect(r.output).not.toContain("kill 4242 && flair restart");
    expect(versionRestartCalls).toBe(0);
    expect(restartCalls).toBe(0);
  }, 120_000);

  // flair#3373: only ESRCH means there is no such process. Any other error
  // from the liveness probe, with or without an errno code, is a warning that
  // adds no issue, and --fix keeps hdb.pid.
  for (const [label, code, shown] of [
    ["EPERM", "EPERM", "EPERM"],
    ["EINVAL", "EINVAL", "EINVAL"],
    ["an error with no code", undefined, "unknown error"],
  ] as const) {
    test(`a live pid that process.kill refuses with ${label} is a warning, adds no issue, and --fix leaves hdb.pid in place`, async () => {
      const pidPath = join(dataDir, "hdb.pid");
      const pid = liveProcess();
      const base: Scenario = {
        expected: { kind: "verified", pid: OWN },
        sockets: [ownSocket],
        connect: "refused",
        healthy: true,
        realBinding: true,
        fix: true,
        pidfileContent: `${pid}\n`,
      };
      const baseline = await runDoctor(base);
      expect(baseline.output).toContain(`PID file: ${pidPath} (process ${pid} is alive)`);
      const r = await runDoctor({ ...base, killError: { pid, code } });
      expect(r.output).toContain(`⚠ PID file: ${pidPath} (process ${pid} could not be checked: ${shown}) — left in place`);
      expect(r.output).toContain(`Check: ps -o user=,command= -p ${pid} (if it is not this install's Harper, remove the file and run flair restart)`);
      expect(r.output).not.toContain("Stale PID file");
      expect(r.output).not.toContain("Removed stale PID file");
      expect(existsSync(pidPath)).toBe(true);
      expect(r.killTargets).toContain(pid);
      expect(issueCount(r.output)).toBe(issueCount(baseline.output));
      expect(r.exit).toBe(baseline.exit);
    }, 120_000);
  }

  test("a fix step that replaces this instance's Harper with a foreign holder counts the FAIL from the reading after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const own: Scenario = { expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused", fix: true };
    const before = await runDoctor(own);
    expect(before.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    const r = await runDoctor({
      ...own,
      fixStep: "launchd-repair",
      afterFix: { expected: { kind: "verified", pid: OWN }, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 }] },
    });
    expect(r.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    expect(r.output).toContain(`not this instance's Harper (pid ${OWN})`);
    expect(r.output).not.toContain(`✓ HTTP listener owner:`);
    expect(issueCount(r.output)).toBe(issueCount(before.output) + 1);
  }, 120_000);

  test("a version restart that replaces the holder counts the FAIL from the reading after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: OWN },
      sockets: [ownSocket],
      connect: "refused" as const,
      healthy: true,
      cliVersion: "0.0.1",
      healthVersion: "0.0.0",
      fix: true,
      fixStep: "version-restart" as const,
    };
    const kept = await runDoctor({ ...base, afterFix: { expected: base.expected, sockets: [ownSocket] } });
    expect(kept.output).toContain("Version mismatch:");
    expect(kept.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    const swapped = await runDoctor({
      ...base,
      afterFix: { expected: base.expected, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 }] },
    });
    expect(swapped.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    expect(swapped.output).not.toContain(`✓ HTTP listener owner:`);
    expect(issueCount(swapped.output)).toBe(issueCount(kept.output) + 1);
  }, 120_000);

  test("a fix step that frees a foreign-held port for this instance's Harper drops the earlier FAIL from the count", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const held = {
      expected: { kind: "verified" as const, pid: OWN },
      sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }],
      connect: "refused" as const,
      fix: true,
      fixStep: "install-tree-restart" as const,
    };
    const stillHeld = await runDoctor({ ...held, afterFix: { expected: held.expected, sockets: held.sockets } });
    expect(stillHeld.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    const freed = await runDoctor({ ...held, afterFix: { expected: held.expected, sockets: [ownSocket] } });
    expect(freed.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    expect(freed.output).not.toContain("✗ HTTP listener owner:");
    expect(issueCount(freed.output)).toBe(issueCount(stillHeld.output) - 1);
  }, 120_000);

  test("without --fix, no holder-changing fix step runs and the row keeps its place and text", async () => {
    const r = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const lines = r.output.split("\n");
    const aliveIndex = lines.findIndex((line) => line.includes("Harper process alive"));
    const versionIndex = lines.findIndex((line) => line.includes("Keys directory missing"));
    const rowIndex = lines.indexOf(`  ✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    expect(rowIndex).toBeGreaterThan(aliveIndex);
    expect(versionIndex).toBeGreaterThan(rowIndex);
    expect(lines.filter((line) => line.includes("HTTP listener owner:"))).toHaveLength(1);
  }, 120_000);

  test("--fix --dry-run with a holder-changing step available prints the row in place, once, from one read", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: OWN },
      sockets: [ownSocket],
      connect: "refused" as const,
      healthy: true,
      cliVersion: "0.0.1",
      healthVersion: "0.0.0",
      fixSteps: ["launchd-repair", "version-restart", "install-tree-restart"] as FixStep[],
    };
    const noFix = await runDoctor({ ...base });
    expect(events).toEqual(["read"]);
    const dry = await runDoctor({
      ...base,
      fix: true,
      dryRun: true,
      afterFix: { expected: base.expected, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }] },
    });
    const row = `  ✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`;
    expect(dry.output).toContain("Would adopt");
    expect(dry.output).toContain("Would run:");
    for (const output of [noFix.output, dry.output]) {
      const lines = output.split("\n");
      const respondingIndex = lines.findIndex((line) => line.includes("Harper responding on port"));
      const mismatchIndex = lines.findIndex((line) => line.includes("Version mismatch:"));
      const rowIndex = lines.indexOf(row);
      expect(respondingIndex).toBeGreaterThanOrEqual(0);
      expect(mismatchIndex).toBeGreaterThan(respondingIndex);
      expect(lines.filter((line) => line.includes("HTTP listener owner:"))).toHaveLength(1);
      expect(rowIndex).toBeGreaterThan(respondingIndex);
      expect(rowIndex).toBeLessThan(mismatchIndex);
    }
    expect(issueCount(dry.output)).toBe(issueCount(noFix.output));
    expect(listenerReads).toBe(1);
    expect(repairCalls).toBe(0);
    expect(restartCalls).toBe(0);
    expect(versionRestartCalls).toBe(0);
  }, 120_000);

  test("a no-op --fix keeps the first reading; a holder-changing step re-reads once after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const base = { expected: { kind: "verified" as const, pid: OWN }, sockets: [ownSocket], connect: "refused" as const, fix: true };
    const noOp = await runDoctor({ ...base });
    expect(noOp.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    expect(listenerReads).toBe(1);
    expect(events).toEqual(["read", "repair"]);
    const changed = await runDoctor({
      ...base,
      fixStep: "launchd-repair",
      afterFix: { expected: base.expected, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }] },
    });
    expect(listenerReads).toBe(2);
    expect(events).toEqual(["read", "repair", "read"]);
    expect(changed.output).toContain(`held by process ${foreignPid}`);
  }, 120_000);

  test("a fix step that replaces the expected pid is reported from the pid read after the step", async () => {
    const oldPid = liveProcessOffFixtureIds();
    const newPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: oldPid },
      sockets: [{ port: FINAL, pid: oldPid, address: "127.0.0.1", family: 4 as const }],
      connect: "refused" as const,
      livePid: oldPid,
      sidecar: true,
      realBinding: true,
      fix: true,
    };
    const before = await runDoctor({ ...base });
    expect(before.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${oldPid}) owns port ${FINAL}`);
    const r = await runDoctor({
      ...base,
      fixStep: "launchd-repair",
      afterFix: {
        expected: { kind: "verified" as const, pid: newPid },
        sockets: [{ port: FINAL, pid: newPid, address: "127.0.0.1", family: 4 as const }],
        pidfile: newPid,
      },
    });
    // Whole-field matching comes from the `(pid N)` delimiters: a pid that contains these digits does not satisfy the check.
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`this instance's Harper (pid ${newPid}) owns port ${FINAL}`);
    expect(rows[0]).not.toContain(`(pid ${oldPid})`);
    expect(issueCount(r.output)).toBe(issueCount(before.output));
  }, 120_000);

  test("a fix step that replaces hdb.pid and leaves the old sidecar reports one verification warning, not the earlier foreign verdict", async () => {
    const ownPid = liveProcessOffFixtureIds();
    const foreignPid = liveProcessOffFixtureIds();
    const newPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: ownPid },
      sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }],
      connect: "refused" as const,
      livePid: ownPid,
      sidecar: true,
      realBinding: true,
      fix: true,
    };
    const held = await runDoctor({ ...base });
    expect(held.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    const r = await runDoctor({
      ...base,
      fixStep: "launchd-repair",
      afterFix: {
        expected: { kind: "unverified" as const, reason: "fixture" },
        sockets: [{ port: FINAL, pid: newPid, address: "127.0.0.1", family: 4 as const }],
        pidfileOnly: newPid,
      },
    });
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("⚠ HTTP listener owner: could not verify");
    expect(rows[0]).not.toContain("held by process");
    expect(rows[0]).not.toContain("owns port");
    expect(issueCount(r.output)).toBe(issueCount(held.output) - 1);
  }, 120_000);

  test("a fix step that replaces hdb.pid after verified ownership reports one sidecar disagreement warning", async () => {
    const oldPid = liveProcessOffFixtureIds();
    const newPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: oldPid },
      sockets: [{ ...ownSocket, pid: oldPid }],
      connect: "refused" as const,
      livePid: oldPid,
      sidecar: true,
      realBinding: true,
      fix: true,
    };
    const before = await runDoctor({ ...base });
    expect(before.output).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${oldPid}) owns port ${FINAL}`);
    const r = await runDoctor({
      ...base,
      fixStep: "launchd-repair",
      afterFix: {
        expected: { kind: "unverified", reason: "fixture" },
        sockets: [{ ...ownSocket, pid: newPid }],
        pidfileOnly: newPid,
      },
    });
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("⚠ HTTP listener owner: could not verify");
    expect(rows[0]).toContain(`(hdb.pid names pid ${newPid} but the sidecar records pid ${oldPid})`);
    expect(r.output).not.toContain("✓ HTTP listener owner:");
    expect(r.output).not.toContain("✗ HTTP listener owner:");
    expect(rows[0]).not.toContain("owns port");
    expect(rows[0]).not.toContain("held by process");
    expect(issueCount(r.output)).toBe(issueCount(before.output));
  }, 120_000);

  test("a verified replacement after a fix step is reported when the first reading had no sidecar", async () => {
    const oldPid = liveProcessOffFixtureIds();
    const newPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: oldPid },
      sockets: [{ port: FINAL, pid: oldPid, address: "127.0.0.1", family: 4 as const }],
      connect: "refused" as const,
      livePid: oldPid,
      realBinding: true,
      fix: true,
    };
    const r = await runDoctor({
      ...base,
      fixStep: "launchd-repair",
      afterFix: {
        expected: { kind: "verified" as const, pid: newPid },
        sockets: [{ port: FINAL, pid: newPid, address: "127.0.0.1", family: 4 as const }],
        pidfile: newPid,
      },
    });
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${newPid}) owns port ${FINAL}`);
    expect(rows[0]).not.toContain("could not verify");
    expect(rows[0]).not.toContain(`(pid ${oldPid})`);
  }, 120_000);

  test("two holder-changing steps in one --fix print one row, counted from the holder after the second", async () => {
    const initialPid = liveProcessOffFixtureIds();
    const firstPid = liveProcessOffFixtureIds();
    const initial = {
      expected: { kind: "verified" as const, pid: OWN },
      sockets: [{ port: FINAL, pid: initialPid, address: "127.0.0.1", family: 4 as const }],
      connect: "refused" as const,
      fix: true,
    };
    // One step ending on this instance's Harper is the reference the two-step run must match.
    const ref = await runDoctor({ ...initial, fixStep: "install-tree-restart", afterFix: { expected: initial.expected, sockets: [ownSocket] } });
    const r = await runDoctor({
      ...initial,
      fixSteps: ["launchd-repair", "install-tree-restart"],
      afterFix: [
        { expected: initial.expected, sockets: [{ port: FINAL, pid: firstPid, address: "127.0.0.1", family: 4 as const }] },
        { expected: initial.expected, sockets: [ownSocket] },
      ],
    });
    // Whole-field matching comes from the `(pid N)` delimiters: a pid that contains these digits does not satisfy the check.
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`✓ HTTP listener owner: this instance's Harper (pid ${OWN}) owns port ${FINAL}`);
    expect(rows[0]).not.toContain(`(pid ${initialPid})`);
    expect(rows[0]).not.toContain(`(pid ${firstPid})`);
    expect(r.output).not.toContain("✗ HTTP listener owner:");
    expect(issueCount(r.output)).toBe(issueCount(ref.output));
  }, 120_000);

  test("a version restart that swaps the holder and then throws is reported from the reading after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const base = {
      expected: { kind: "verified" as const, pid: OWN },
      sockets: [ownSocket],
      connect: "refused" as const,
      healthy: true,
      cliVersion: "0.0.1",
      healthVersion: "0.0.0",
    };
    const before = await runDoctor({ ...base });
    const r = await runDoctor({
      ...base,
      fix: true,
      fixStep: "version-restart",
      versionRestartThrows: true,
      afterFix: { expected: base.expected, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }] },
    });
    expect(r.output).toContain("Restart failed");
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`held by process ${foreignPid}`);
    expect(rows[0]).not.toContain(`✓ HTTP listener owner:`);
    expect(issueCount(r.output)).toBe(issueCount(before.output) + 1);
  }, 120_000);

  test("an install-tree restart that swaps the holder and then throws is reported from the reading after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const before = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      fix: true,
      fixStep: "install-tree-restart",
      installTreeRestartThrows: true,
      afterFix: { expected: { kind: "verified" as const, pid: OWN }, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }] },
    });
    expect(r.output).toContain("the restart failed");
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`held by process ${foreignPid}`);
    expect(rows[0]).not.toContain(`✓ HTTP listener owner:`);
    expect(issueCount(r.output)).toBe(issueCount(before.output) + 2);
  }, 120_000);

  test("a launchd repair that swaps the holder and returns failed is reported from the reading after it", async () => {
    const foreignPid = liveProcessOffFixtureIds();
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused", fix: true });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [ownSocket],
      connect: "refused",
      fix: true,
      fixStep: "launchd-repair",
      launchdRepairOutcome: "failed",
      afterFix: { expected: { kind: "verified" as const, pid: OWN }, sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 as const }] },
    });
    expect(r.output).toContain("could not adopt the instance into launchd");
    const rows = r.output.split("\n").filter((line) => line.includes("HTTP listener owner:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`held by process ${foreignPid}`);
    expect(rows[0]).not.toContain(`✓ HTTP listener owner:`);
    expect(issueCount(r.output)).toBe(issueCount(pass.output) + 2);
  }, 120_000);

  // flair#3481: the real action's platform decision. FLAIR_HTTP_BIND=0.0.0.0 is
  // accepted on Linux and refused elsewhere, so each platform stub must see its
  // own branch, not a constant.
  test("FLAIR_HTTP_BIND=0.0.0.0 prints no row on Linux and the warning, consequence and remedy elsewhere", async () => {
    const realPlatform = process.platform;
    const runOn = async (platform: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      return runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    };
    try {
      process.env.FLAIR_HTTP_BIND = "0.0.0.0";
      const linux = await runOn("linux");
      expect(issueCount(linux.output)).toBeGreaterThanOrEqual(0);
      expect(linux.output).not.toContain("HTTP bind:");
      for (const platform of ["darwin", "freebsd"] as const) {
        const other = await runOn(platform);
        expect(issueCount(other.output)).toBeGreaterThanOrEqual(0);
        expect(other.output).toContain(`⚠ HTTP bind: configured HTTP bind 0.0.0.0 is not accepted by the listener proof on ${platform}: this HTTP bind alone cannot prove the 127.0.0.1 endpoint on this platform.`);
        expect(other.output).toContain("If Harper has no other qualifying listener on that port, the credential guard refuses local backup at its default address.");
        expect(other.output).toContain("For direct starts, set FLAIR_HTTP_BIND=127.0.0.1, or unset it and set httpBind: 127.0.0.1 in the active Flair configuration. If a service defines the HTTP bind, update that setting. Restart Harper.");
        expect(issueCount(other.output)).toBe(issueCount(linux.output));
      }
    } finally {
      delete process.env.FLAIR_HTTP_BIND;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  }, 180_000);

  // flair#3481: a persisted wildcard is a warning only. Its restart, repair and
  // subprocess-restart events must equal the loopback control's in every mode.
  test("a persisted wildcard adds no restart, repair or subprocess-restart beside the loopback control", async () => {
    const capture = () => ({ events: events.filter((e) => e !== "read"), restartCalls, repairCalls, versionRestartCalls });
    for (const mode of [{}, { fix: true }, { fix: true, dryRun: true }] as const) {
      const wildcard = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused", ...mode, httpBind: "::" });
      const wildcardCalls = capture();
      expect(wildcard.output).toContain("⚠ HTTP bind: configured HTTP bind :: is not accepted by the listener proof on");
      const control = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused", ...mode, httpBind: "127.0.0.1" });
      expect(control.output).not.toContain("HTTP bind:");
      expect(wildcardCalls).toEqual(capture());
      expect(issueCount(wildcard.output)).toBe(issueCount(control.output));
    }
  }, 180_000);
});
