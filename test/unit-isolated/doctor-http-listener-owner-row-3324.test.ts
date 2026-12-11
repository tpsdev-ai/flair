/**
 * doctor-http-listener-owner-row-3324.test.ts — flair#3324 slice 3a.
 *
 * Drives the REAL `flair doctor` action through its `bindCli` seam. Doctor's row, the listener decision, rendering and issue accounting are real; the other bindings, every fetch, the `npm`, `npx` and `lsof` stubs on PATH and the listener-table and TCP-probe seams are fixtures. One test binds the real `resolveExpectedHttpOwnerPid` through `bindDoctorCli` against a real hdb.pid and identity record.
 * Isolation: HOME and cwd are a scratch directory, PATH holds those three stubs
 * and a link to the host's start-time tool (`getconf` on Linux, `ps` on macOS),
 * and every fetch is answered in this file.
 */
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoctorCli } from "../../src/commands/doctor.ts";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.ts";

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
// readProcessStartTimeMs asks getconf for the tick rate on Linux and ps for
// the start time on macOS.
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

type Scenario = {
  /** What the expected-pid binding answers. */
  expected: { kind: "verified"; pid: number } | { kind: "unverified"; reason: string };
  /** Sockets on the probed port. */
  sockets: Array<{ port: number; pid: number; address: string; family: 4 | 6 }>;
  connect: "refused" | "accepted" | "unverified";
  /** Answer /Health 2xx instead of the usual non-2xx. */
  healthy?: boolean;
  fix?: boolean;
  /** Write a sidecar naming the live hdb.pid process, with its real start time. */
  sidecar?: boolean;
  /** Use an already-spawned live fixture process as hdb.pid instead of spawning one. */
  livePid?: number;
  /** Use the real expected-pid function that src/cli.ts bound. */
  realBinding?: boolean;
  /** Make the listener-table seam return an unavailable read. */
  listenerUnavailable?: { reason: string; remedy: string };
  /** Put a directory at hdb.pid, so the path exists and every read of it fails. */
  pidfileDirectory?: boolean;
  /** Exact hdb.pid contents instead of the live pid (flair#3373). */
  pidfileContent?: string;
  /** Make process.kill throw for this pid before any real call: an error with this errno code, or with none (flair#3373). */
  killError?: { pid: number; code?: string };
};

let scenario: Scenario = { expected: { kind: "verified", pid: OWN }, sockets: [], connect: "refused" };
let listenerReads = 0;
let connectCalls = 0;

function bindings(): DoctorCli {
  return {
    api: async () => [],
    assessInstallTree: () => ({ kind: "same" }),
    checkAgentRegistered: async () => ({ state: "unknown", detail: "fixture" }),
    classifyOpsSocketPosture: () => ({ flagged: false }),
    configPath: () => join(dataDir, "config.yml"),
    defaultDataDir: () => dataDir,
    flairPackageDir: () => join(home, "pkg"),
    listeningPidsOnPort: () => [],
    persistDefaultInstallCoordinates: () => {},
    planLaunchdRepairFor: () => ({ plan: { kind: "no-op", reason: "already-managed", detail: "fixture" }, config: null }),
    probeFlairReachable: async () => false,
    readHarperConfig: () => null,
    readPortFromConfig: () => FINAL,
    relativeTime: () => "now",
    repairLaunchdManagement: async () => ({ kind: "no-op", reason: "already-managed", detail: "fixture" }),
    repointMainServiceUnit: () => ({ kind: "no-op", detail: "fixture" }),
    resolveExpectedHttpOwnerPid: fixtureResolve,
    resolveHttpPort: () => FINAL,
    verifyDoctorRosterInstance: async () => ({ kind: "not-run", reason: "fixture: no credential", remedy: "fixture remedy" }),
    restartFlair: async () => {},
    resolveOpsPort: () => 0,
    verifyAuditLog: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    verifySemanticSearch: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    __pkgVersion: "0.0.0",
  } as DoctorCli;
}

async function runDoctor(s: Scenario): Promise<{ output: string; exit: number | undefined; killTargets: unknown[] }> {
  scenario = s;
  const live = s.livePid ?? liveProcess();
  rmSync(join(dataDir, "hdb.pid"), { recursive: true, force: true });
  if (s.pidfileDirectory) mkdirSync(join(dataDir, "hdb.pid"));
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
  connectCalls = 0;
  owner.setHttpListenerOwnerReadForTests(() => {
    listenerReads++;
    return s.listenerUnavailable
      ? { kind: "unavailable", reason: s.listenerUnavailable.reason, remedy: s.listenerUnavailable.remedy }
      : { kind: "sockets", sockets: s.sockets };
  });
  owner.setHttpListenerOwnerConnectForTests(async () => {
    connectCalls++;
    return s.connect;
  });
  const lines: string[] = [];
  let exit: number | undefined;
  // Every pid doctor passes to process.kill, recorded before the real call (flair#3373).
  const killTargets: unknown[] = [];
  const realKill = process.kill.bind(process);
  const spies = [
    spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      killTargets.push(pid);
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
        return s.healthy
          ? Response.json({ ok: true, version: "0.0.0", searchReady: true, buildCommit: null, capabilities: [] })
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
  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "fixture exit") throw error;
  } finally {
    for (const spy of spies) spy.mockRestore();
    owner.setHttpListenerOwnerReadForTests(null);
    owner.setHttpListenerOwnerConnectForTests(null);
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
    const foreignPid = liveProcess();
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
    const foreignPid = liveProcess();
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
    const foreignPid = liveProcess();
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
    expect(r.output).toContain("HTTP listener owner:");
    expect(r.output).not.toContain(`HTTP listener owner: this instance's Harper`);
    expect(r.output).not.toContain("Stale PID file");
    expect(r.output).toMatch(/\d+ issues? found/);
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
    expect(r.output).not.toContain(`PID file: ${pidPath} (process`);
    expect(r.output).not.toContain("Stale PID file");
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
      realBinding: true,
      fix: true,
      pidfileContent: `${dead}\n`,
    });
    expect(r.output).toContain(`Stale PID file: ${pidPath} (process ${dead} is dead)`);
    expect(r.output).toContain("Removed stale PID file");
    expect(existsSync(pidPath)).toBe(false);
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
});
