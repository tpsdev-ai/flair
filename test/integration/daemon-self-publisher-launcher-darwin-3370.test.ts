// daemon-self-publisher-launcher-darwin-3370.test.ts — flair#3370 slice 2b.
//
// Executes the product launchd launcher itself twice against one non-default
// root and configured port. No CLI start, no CLI init and no fixture identity
// write: the replacement process's own publication is the identity the real
// resolver reports.
//
// Darwin-only. Linux cannot run this file; the macOS test-darwin-gated job runs
// it explicitly three times. HOME and every Harper path are under one throwaway
// scratch directory, and teardown signals only pids this file spawned.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveExpectedHttpOwnerPid } from "../../src/cli.ts";
import { isStartTimeMatch } from "../../src/lib/daemon-liveness.ts";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.ts";
import { nodeBin } from "../helpers/node-runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HARPER_BIN = join(REPO_ROOT, "node_modules", "harper", "dist", "bin", "harper.js");
const LAUNCHER = join(REPO_ROOT, "templates", "launchd", "start-flair-with-admin-pass.sh");
const MODELS_DIR = join(REPO_ROOT, "models");
// config.yaml's pluginModule. `bun run build:cli` emits it; `bun run build` does not.
const BOOT_MODULE = join(REPO_ROOT, "dist", "daemon-identity-boot.js");

interface RunningHarper {
  child: ChildProcess;
  pid: number;
  /** Everything the launcher's process has written to stdout and stderr so far. */
  output: () => string;
}

const liveProcesses = new Set<number>();
let scratch: string;
let home: string;
let root: string;
let adminPassFile: string;

function stripAmbientFlair(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function launcherEnv(port: number): Record<string, string> {
  return {
    ...stripAmbientFlair(process.env),
    HOME: home,
    ROOTPATH: root,
    FLAIR_MODELS_DIR: MODELS_DIR,
    DEFAULTS_MODE: "dev",
    HDB_ADMIN_USERNAME: "admin",
    THREADS_COUNT: "1",
    NODE_HOSTNAME: "127.0.0.1",
    MQTT_NETWORK_PORT: "null",
    MQTT_NETWORK_SECUREPORT: "null",
    MQTT_WEBSOCKET: "false",
    THREADS_DEBUG: "false",
    OPERATIONSAPI_NETWORK_PORT: "null",
    HTTP_PORT: `127.0.0.1:${port}`,
    CONFIRM_DOWNGRADE: "yes",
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

function readSidecar(): { pid: number; startTimeMs: number; port: number } | null {
  const path = join(root, "flair-daemon.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string, running: RunningHarper): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}; launcher output:\n${running.output()}`);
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

async function stopProcess(child: ChildProcess, pid: number, label: string): Promise<void> {
  liveProcesses.delete(pid);
  if (isAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    await Promise.race([
      new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 8_000)),
    ]);
  }
  if (isAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await Promise.race([
      new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 3_000)),
    ]);
  }
  if (isAlive(pid)) throw new Error(`${label} did not exit`);
}

function installRoot(env: Record<string, string>): void {
  const result = spawnSync(nodeBin({ env }), [HARPER_BIN, "install"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf-8",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`harper install exited ${result.status}: ${result.stderr}\n${result.stdout}`);
}

function launch(port: number): RunningHarper {
  const env = {
    ...launcherEnv(port),
    FLAIR_TEST_ALLOW_BUN_HARPER: "run the product launchd launcher, which execs the node binary it is given",
  };
  const child = spawn("/bin/sh", [LAUNCHER, adminPassFile, nodeBin({ env }), HARPER_BIN], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
  const pid = child.pid;
  if (!pid) throw new Error("launcher did not report a pid");
  liveProcesses.add(pid);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  return { child, pid, output: () => output };
}

beforeAll(async () => {
  if (process.platform !== "darwin") return;
  if (!existsSync(BOOT_MODULE)) {
    throw new Error(
      `${BOOT_MODULE} is missing: run \`bun run build && bun run build:cli\` before this file. config.yaml names it as Harper's pluginModule, and the launched Harper publishes flair-daemon.json only from that module.`,
    );
  }
  scratch = mkdtempSync(join(tmpdir(), "flair3370-launcher-"));
  home = join(scratch, "home");
  root = join(scratch, "root");
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o700);
  adminPassFile = join(scratch, "admin-pass");
  writeFileSync(adminPassFile, "test123\n", { mode: 0o600 });
  chmodSync(adminPassFile, 0o600);
  const installEnv = launcherEnv(0);
  delete installEnv.HTTP_PORT;
  // harper install reads the admin password from the environment and otherwise prompts for it on a
  // terminal the test does not have. Only the install gets it: every launch reads it from the pass file.
  installEnv.HDB_ADMIN_PASSWORD = "test123";
  installRoot(installEnv);
}, 180_000);

afterAll(async () => {
  for (const pid of [...liveProcesses]) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  liveProcesses.clear();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const darwinOnly = process.platform === "darwin";

describe("product launcher self-publication", () => {
  test.skipIf(!darwinOnly)("a second launcher run publishes the replacement pid and configured port", async () => {
    const port = await freePort();

    const first = launch(port);
    await waitFor(() => readSidecar() !== null, 150_000, "first published identity", first);
    const firstSidecar = readSidecar()!;
    expect(firstSidecar.pid).toBe(first.pid);
    expect(firstSidecar.port).toBe(port);
    expect(isStartTimeMatch(readProcessStartTimeMs(first.pid)!, firstSidecar.startTimeMs)).toBe(true);
    await stopProcess(first.child, first.pid, "first launcher process");
    expect(isAlive(first.pid)).toBe(false);

    const second = launch(port);
    try {
      await waitFor(() => readSidecar()?.pid === second.pid, 150_000, "replacement published identity", second);
      await waitHealth(port, 150_000);
      const replacement = readSidecar()!;
      expect(replacement.pid).toBe(second.pid);
      expect(replacement.port).toBe(port);
      expect(isStartTimeMatch(readProcessStartTimeMs(second.pid)!, replacement.startTimeMs)).toBe(true);
      expect(resolveExpectedHttpOwnerPid(root, port)).toEqual({ kind: "verified", pid: second.pid });
    } finally {
      await stopProcess(second.child, second.pid, "replacement launcher process");
    }
  }, 400_000);
});
