// daemon-self-publisher-linux-3370.test.ts — flair#3370 slice 2b, real seams.
//
// The packaged app is unpacked and run with the pinned Node and the pinned
// Harper. Three lifecycles are exercised against it:
//   1. A direct `node <harper> run <app>` is stopped and relaunched on the same
//      non-default root and configured port; the replacement process's own
//      publication is the identity the real resolver reports.
//   2. A controlled foreign HTTP holder occupies the attempted port while the
//      launching Harper still publishes its configured port; the real
//      dist/cli.js doctor names the holder, and hiding the generated sidecar
//      changes exactly that row's issue.
//   3. The actual CLI start action is interrupted while its child is held
//      before Harper's entry; the surviving child's own publication is what
//      the real resolver reports afterwards.
//
// Linux-only: the direct and interrupted cases drive the direct-start path, and the doctor case drives the Linux /proc listener reader.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveExpectedHttpOwnerPid } from "../../src/cli.ts";
import { isStartTimeMatch } from "../../src/lib/daemon-liveness.ts";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.ts";
import { nodeBin } from "../helpers/node-runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HARPER_BIN = join(REPO_ROOT, "node_modules", "harper", "dist", "bin", "harper.js");
const HARPER_LOGGER = join(REPO_ROOT, "node_modules", "harper", "dist", "utility", "logging", "harper_logger.js");
const MODELS_DIR = join(REPO_ROOT, "models");
const HOLDER_FIXTURE = join(import.meta.dir, "..", "fixtures", "daemon-self-publisher-3370", "foreign-http-holder.mjs");
const HOLD_PRELOAD = join(import.meta.dir, "..", "fixtures", "daemon-self-publisher-3370", "hold-before-harper.cjs");

interface RunningHarper {
  child: ChildProcess;
  pid: number;
  log: () => string;
}

const liveProcesses = new Set<number>();
let scratch: string;
let appDir: string;
let cliJs: string;

function stripAmbientFlair(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function serverEnv(home: string, root: string, port: number, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...stripAmbientFlair(process.env),
    HOME: home,
    ROOTPATH: root,
    FLAIR_MODELS_DIR: MODELS_DIR,
    DEFAULTS_MODE: "dev",
    HDB_ADMIN_USERNAME: "admin",
    HDB_ADMIN_PASSWORD: "test123",
    THREADS_COUNT: "1",
    NODE_HOSTNAME: "127.0.0.1",
    MQTT_NETWORK_PORT: "null",
    MQTT_NETWORK_SECUREPORT: "null",
    MQTT_WEBSOCKET: "false",
    THREADS_DEBUG: "false",
    OPERATIONSAPI_NETWORK_PORT: "null",
    HTTP_PORT: `127.0.0.1:${port}`,
    CONFIRM_DOWNGRADE: "yes",
    ...extra,
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolvePort(port) : reject(new Error("no free port"))));
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

function readSidecar(root: string): { pid: number; startTimeMs: number; port: number; flairVersion: string } | null {
  const path = join(root, "flair-daemon.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function readPidfile(root: string): number | null {
  const path = join(root, "hdb.pid");
  if (!existsSync(path)) return null;
  const value = Number(readFileSync(path, "utf-8").trim());
  return Number.isInteger(value) && value > 0 ? value : null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitExit(child: ChildProcess, timeoutMs: number, label: string): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveExit();
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      finish();
    }, timeoutMs);
    child.once("exit", finish);
  });
  if (child.exitCode === null && child.signalCode === null) throw new Error(`${label} did not exit within ${timeoutMs}ms`);
}

async function stopProcess(child: ChildProcess, pid: number, label: string): Promise<void> {
  liveProcesses.delete(pid);
  if (isAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    await Promise.race([
      new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);
  }
  if (isAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  await waitExit(child, 5_000, label);
}

function installRoot(root: string, env: Record<string, string>): void {
  const result = spawnSync(nodeBin({ env }), [HARPER_BIN, "install"], {
    cwd: appDir,
    env,
    encoding: "utf-8",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`harper install exited ${result.status}: ${result.stderr}\n${result.stdout}`);
}

function spawnHarper(root: string, port: number, env: Record<string, string>): RunningHarper {
  let log = "";
  const child = spawn(nodeBin({ env }), [HARPER_BIN, "run", appDir], {
    cwd: appDir,
    env,
    detached: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
  const append = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-200_000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const pid = child.pid;
  if (!pid) throw new Error("Harper did not report a pid");
  liveProcesses.add(pid);
  return { child, pid, log: () => log };
}

async function waitHealth(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/Health`, { signal: AbortSignal.timeout(2_000) });
      if (res.status > 0) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`no /Health answer on port ${port} within ${timeoutMs}ms`);
}

function runDoctor(home: string, port: number): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = { ...stripAmbientFlair(process.env), HOME: home };
  // No usable admin credential: nothing to authenticate the roster reads with.
  delete env.FLAIR_ADMIN_PASS;
  delete env.HDB_ADMIN_PASSWORD;
  const result = spawnSync(nodeBin({ env }), [cliJs, "doctor", "--port", String(port)], {
    cwd: appDir,
    env,
    encoding: "utf-8",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function issueCount(stdout: string): number {
  const match = /(\d+) issues? found/.exec(stdout);
  if (!match) throw new Error(`doctor summary not found in:\n${stdout}`);
  return Number(match[1]);
}

async function startHolder(port: number, auditPath: string): Promise<RunningHarper> {
  let log = "";
  const child = spawn(process.execPath, [HOLDER_FIXTURE], {
    env: { ...process.env, HOLDER_PORT: String(port), HOLDER_SIGNAL_AUDIT: auditPath },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
  child.stdout?.on("data", (chunk: Buffer) => (log += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (log += chunk.toString()));
  const pid = child.pid;
  if (!pid) throw new Error("holder did not report a pid");
  liveProcesses.add(pid);
  await waitFor(() => log.includes("HOLDER_READY"), 10_000, "foreign HTTP holder");
  return { child, pid, log: () => log };
}

async function packApp(): Promise<void> {
  const result = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch, "--silent", REPO_ROOT], {
    cwd: scratch,
    encoding: "utf-8",
    timeout: 180_000,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`npm pack exited ${result.status}: ${result.stderr}\n${result.stdout}`);
  const tgz = readdirSync(scratch).find((name) => name.endsWith(".tgz"));
  if (!tgz) throw new Error("npm pack wrote no tarball");
  appDir = join(scratch, "app");
  mkdirSync(appDir, { recursive: true });
  const extract = spawnSync("tar", ["-xzf", join(scratch, tgz), "-C", appDir, "--strip-components=1"], {
    cwd: scratch,
    encoding: "utf-8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  if (extract.status !== 0) throw new Error(`tar exited ${extract.status}: ${extract.stderr}`);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(appDir, "node_modules"));
  cliJs = join(appDir, "dist", "cli.js");
  if (!existsSync(cliJs)) throw new Error("packed app has no dist/cli.js");
  if (!existsSync(join(appDir, "dist", "daemon-identity-boot.js"))) {
    throw new Error("packed app has no dist/daemon-identity-boot.js");
  }
}

beforeAll(async () => {
  if (process.platform !== "linux") return;
  scratch = mkdtempSync(join(tmpdir(), "flair-3370-int-"));
  await packApp();
}, 240_000);

afterAll(async () => {
  for (const pid of [...liveProcesses]) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  liveProcesses.clear();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const linuxOnly = process.platform === "linux";

describe("daemon self-publication on the real packaged app", () => {
  test.skipIf(!linuxOnly)("the loaded Harper exposes the logger the warning adapter reads", () => {
    expect(existsSync(HARPER_LOGGER)).toBe(true);
    const loaded = createRequire(import.meta.url)(HARPER_LOGGER) as {
      default?: { warn?: unknown };
      warn?: unknown;
    };
    const logger = loaded.default ?? loaded;
    expect(typeof logger.warn).toBe("function");
  }, 30_000);

  test.skipIf(!linuxOnly)("a direct run's replacement publishes the surviving pid and configured port", async () => {
    const home = join(scratch, "direct-home");
    const root = join(scratch, "direct-root");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    const port = await freePort();
    const env = serverEnv(home, root, port);
    installRoot(root, env);

    const first = spawnHarper(root, port, env);
    await waitFor(() => readSidecar(root) !== null, 120_000, "first sidecar");
    await waitHealth(port, 120_000);
    const firstSidecar = readSidecar(root)!;
    expect(firstSidecar.pid).toBe(first.pid);
    expect(firstSidecar.port).toBe(port);
    expect(isStartTimeMatch(readProcessStartTimeMs(first.pid)!, firstSidecar.startTimeMs)).toBe(true);
    await stopProcess(first.child, first.pid, "first Harper");
    expect(isAlive(first.pid)).toBe(false);

    const second = spawnHarper(root, port, env);
    try {
      await waitFor(() => {
        const record = readSidecar(root);
        return record !== null && record.pid === second.pid;
      }, 120_000, "replacement sidecar");
      await waitHealth(port, 120_000);
      const replacement = readSidecar(root)!;
      expect(replacement.pid).toBe(second.pid);
      expect(replacement.port).toBe(port);
      expect(isStartTimeMatch(readProcessStartTimeMs(second.pid)!, replacement.startTimeMs)).toBe(true);
      expect(readPidfile(root)).toBe(second.pid);

      const resolved = resolveExpectedHttpOwnerPid(root, port);
      expect(resolved).toEqual({ kind: "verified", pid: second.pid });

      const probe = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "scripts", "ci", "boot-probe.mjs"), "pid", join(root, "flair-daemon.json")],
        { encoding: "utf-8", timeout: 10_000, killSignal: "SIGKILL" },
      );
      expect(probe.status).toBe(0);
      expect(probe.stdout.trim()).toBe(String(second.pid));
    } finally {
      await stopProcess(second.child, second.pid, "replacement Harper");
    }
  }, 300_000);

  test.skipIf(!linuxOnly)("doctor names a foreign holder; hiding the generated sidecar changes exactly that issue", async () => {
    const home = join(scratch, "doctor-home");
    const root = join(home, ".flair", "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    const port = await freePort();
    const auditPath = join(scratch, "holder-signals.txt");
    const holder = await startHolder(port, auditPath);
    const env = serverEnv(home, root, port);
    installRoot(root, env);
    const harper = spawnHarper(root, port, env);
    try {
      await waitFor(() => readSidecar(root) !== null, 120_000, "launching Harper's sidecar");
      const sidecar = readSidecar(root)!;
      expect(sidecar.pid).toBe(harper.pid);
      expect(sidecar.port).toBe(port);

      const withSidecar = runDoctor(home, port);
      expect(withSidecar.status).toBe(1);
      const withCount = issueCount(withSidecar.stdout);
      expect(withSidecar.stdout).toContain(
        `HTTP listener owner: HTTP port ${port} is held by process ${holder.pid}`,
      );
      expect(withSidecar.stdout).toContain("not this instance's Harper (pid " + harper.pid + ")");
      expect(withSidecar.stdout).toContain("Fix: Stop that process or choose another port, then run 'flair restart'.");

      const saved = join(scratch, "generated-sidecar.json");
      writeFileSync(saved, readFileSync(join(root, "flair-daemon.json")));
      rmSync(join(root, "flair-daemon.json"));
      const withoutSidecar = runDoctor(home, port);
      expect(withoutSidecar.status).toBe(1);
      expect(issueCount(withoutSidecar.stdout)).toBe(withCount - 1);
      expect(withoutSidecar.stdout).toContain("HTTP listener owner: could not verify the process on HTTP port " + port);
      expect(withoutSidecar.stdout).toContain("flair-daemon.json is absent");
      writeFileSync(join(root, "flair-daemon.json"), readFileSync(saved));

      const alive = await fetch(`http://127.0.0.1:${port}/__alive`, { signal: AbortSignal.timeout(2_000) });
      expect(alive.status).toBe(200);
      expect(existsSync(auditPath) ? readFileSync(auditPath, "utf-8") : "").toBe("");
      expect(isAlive(holder.pid)).toBe(true);
    } finally {
      await stopProcess(harper.child, harper.pid, "launching Harper");
      await stopProcess(holder.child, holder.pid, "foreign HTTP holder");
    }
  }, 1_200_000);

  test.skipIf(!linuxOnly)("an interrupted CLI start leaves a surviving child that published itself", async () => {
    const home = join(scratch, "interrupted-home");
    const root = join(home, ".flair", "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    const port = await freePort();
    const env = serverEnv(home, root, port);
    installRoot(root, env);

    const childHeld = join(scratch, "child-held.txt");
    const childPidFile = join(scratch, "child-pid.txt");
    const healthMarker = join(scratch, "health-fetches.txt");
    const release = join(scratch, "release-child");
    const cliEnv: Record<string, string> = {
      ...serverEnv(home, root, port),
      NODE_OPTIONS: `--require=${HOLD_PRELOAD}`,
      FLAIR_3370_CHILD_HELD: childHeld,
      FLAIR_3370_CHILD_PID: childPidFile,
      FLAIR_3370_HEALTH: healthMarker,
      FLAIR_3370_RELEASE: release,
    };

    const cli = spawn(nodeBin({ env: cliEnv }), [cliJs, "start", "--port", String(port)], {
      cwd: appDir,
      env: cliEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    const cliPid = cli.pid;
    if (!cliPid) throw new Error("CLI start did not report a pid");
    expect(isAlive(cliPid)).toBe(true);

    try {
      await waitFor(() => existsSync(childHeld) && existsSync(healthMarker), 90_000, "held child and CLI health fetch");
      const childPid = Number(readFileSync(childPidFile, "utf-8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isAlive(cliPid)).toBe(true);
      expect(readPidfile(root)).toBeNull();
      expect(readSidecar(root)).toBeNull();

      try { process.kill(cliPid, "SIGTERM"); } catch { /* gone */ }
      await waitExit(cli, 20_000, "CLI start");
      writeFileSync(release, "go");

      await waitFor(() => readSidecar(root) !== null, 180_000, "surviving child's sidecar");
      await waitHealth(port, 180_000);
      const record = readSidecar(root)!;
      expect(record.pid).toBe(childPid);
      expect(record.port).toBe(port);
      expect(isStartTimeMatch(readProcessStartTimeMs(childPid)!, record.startTimeMs)).toBe(true);
      expect(readPidfile(root)).toBe(childPid);
      expect(resolveExpectedHttpOwnerPid(root, port)).toEqual({ kind: "verified", pid: childPid });

      liveProcesses.add(childPid);
      try { process.kill(childPid, "SIGTERM"); } catch { /* gone */ }
      await waitFor(() => !isAlive(childPid), 20_000, "surviving child exit");
      liveProcesses.delete(childPid);
    } finally {
      if (isAlive(cliPid)) {
        try { process.kill(cliPid, "SIGKILL"); } catch { /* gone */ }
      }
      for (const path of [childHeld, childPidFile, healthMarker]) {
        if (existsSync(path)) rmSync(path, { force: true });
      }
    }
  }, 400_000);
});
