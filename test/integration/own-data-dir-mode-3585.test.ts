// own-data-dir-mode-3585.test.ts — flair#3585, real Harper and the built CLI.
//
// A data directory can be writable by its group: a server that no `flair` command
// starts keeps the mode the umask gave it. Flair writes no flair-daemon.json into
// such a directory, and without that record `flair stop` and `flair restart` refuse.
//
//   - in a real flair home, Flair removes the group's write permission itself
//     and says so once;
//   - when ~/.flair is a link, the directory is not Flair's to change: every
//     command names the directory, the cause and the command that helps.
//
// SAFETY — HOME is a throwaway directory without a launchd plist, so the CLI
// starts and stops Harper directly. Every port is a free one. Teardown signals
// only the pids this file started.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nodeBin } from "../helpers/node-runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLI_JS = join(REPO_ROOT, "dist", "cli.js");
const HARPER_BIN = join(REPO_ROOT, "node_modules", "harper", "dist", "bin", "harper.js");
const versionIn = (dir: string): string => JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).version;
/** A server writes its own record only on the Harper version that Flair pins; on another one the CLI writes it. */
const PINNED_HARPER = versionIn(join(REPO_ROOT, "node_modules", "harper"))
  === JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8")).dependencies.harper;

const started = new Set<number>();
let scratch: string;

/** Keep a pid for the teardown. An empty hdb.pid reads as 0, which would signal this process's own group. */
function noteStarted(pid: number | undefined): void {
  if (pid !== undefined && Number.isInteger(pid) && pid > 0) started.add(pid);
}

function env(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)) out[key] = value;
  }
  return { ...out, HOME: home, FLAIR_MODELS_DIR: join(REPO_ROOT, "models"), HDB_ADMIN_USERNAME: "admin", HDB_ADMIN_PASSWORD: "test123", ...extra };
}

/** The environment of a Harper that no `flair` command starts, as a systemd unit has it. */
function harperEnv(home: string, port: number): Record<string, string> {
  return env(home, {
    ROOTPATH: join(home, ".flair", "data"),
    DEFAULTS_MODE: "dev",
    THREADS_COUNT: "1",
    NODE_HOSTNAME: "127.0.0.1",
    MQTT_NETWORK_PORT: "null",
    MQTT_NETWORK_SECUREPORT: "null",
    MQTT_WEBSOCKET: "false",
    THREADS_DEBUG: "false",
    OPERATIONSAPI_NETWORK_PORT: "null",
    HTTP_PORT: `127.0.0.1:${port}`,
    CONFIRM_DOWNGRADE: "yes",
  });
}

/** A free HTTP port whose lower neighbour, the operations port, is free too. */
async function freePort(): Promise<number> {
  const listen = (port: number): Promise<Server | null> => new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen(port, "127.0.0.1", () => done(server));
  });
  const close = (server: Server): Promise<void> => new Promise((done) => server.close(() => done()));
  for (let attempt = 0; attempt < 20; attempt++) {
    const http = await listen(0);
    if (!http) continue;
    const port = (http.address() as { port: number }).port;
    const ops = await listen(port - 1);
    await close(http);
    if (!ops) continue;
    await close(ops);
    return port;
  }
  throw new Error("no free pair of ports");
}

function installHarper(home: string): string {
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const installEnv = harperEnv(home, 0);
  delete installEnv.HTTP_PORT;
  const result = spawnSync(nodeBin({ env: installEnv }), [HARPER_BIN, "install"], {
    cwd: REPO_ROOT, env: installEnv, encoding: "utf-8", timeout: 120_000, killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`harper install exited ${result.status}: ${result.stderr}\n${result.stdout}`);
  chmodSync(dataDir, 0o775);
  return dataDir;
}

function flair(home: string, ...args: string[]): { status: number | null; text: string } {
  const result = spawnSync(nodeBin(), [CLI_JS, ...args], {
    cwd: home, env: env(home), encoding: "utf-8", timeout: 100_000, killSignal: "SIGKILL",
  });
  if (existsSync(join(home, ".flair", "data", "hdb.pid"))) noteStarted(pidIn(home));
  return { status: result.status, text: `$ flair ${args.join(" ")} (${result.status ?? result.signal})\n${result.stdout}${result.stderr}` };
}

const recordPath = (home: string): string => join(home, ".flair", "data", "flair-daemon.json");
const recordedPid = (home: string): number | null => (existsSync(recordPath(home)) ? JSON.parse(readFileSync(recordPath(home), "utf-8")).pid : null);
const pidIn = (home: string): number => Number(readFileSync(join(home, ".flair", "data", "hdb.pid"), "utf-8").trim());
const modeOf = (dir: string): string => (statSync(dir).mode & 0o7777).toString(8);
const times = (text: string, part: string): number => text.split(part).length - 1;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(done: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function answers(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/Health`, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

beforeAll(() => {
  if (!existsSync(CLI_JS)) throw new Error("dist/cli.js is missing: run `bun run build && bun run build:cli`");
  // Harper puts a socket below the data directory, so the path must be short.
  scratch = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "f3585-")));
});

afterAll(() => {
  for (const pid of started) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** A Harper that no `flair` command starts, once it answers. */
async function startServer(home: string, port: number): Promise<{ pid: number; log: () => string }> {
  const serverEnv = harperEnv(home, port);
  const server = spawn(nodeBin({ env: serverEnv }), [HARPER_BIN, "run", REPO_ROOT], {
    cwd: REPO_ROOT, env: serverEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 400_000, killSignal: "SIGKILL",
  });
  const pid = server.pid!;
  noteStarted(server.pid);
  let log = "";
  server.stdout.on("data", (chunk) => { log += String(chunk); });
  server.stderr.on("data", (chunk) => { log += String(chunk); });
  await waitFor(async () => server.exitCode !== null || (await answers(port)), "the server's answer");
  expect(server.exitCode, log).toBeNull();
  return { pid, log: () => log };
}

test("in the flair home a server's own start, `flair start`, `restart` and `stop` each tighten the directory and say so once", async () => {
  const home = join(scratch, "own");
  const dataDir = installHarper(home);
  const port = await freePort();
  const at = ["--port", String(port)];
  const line = `Data directory ${dataDir} was group-writable; permissions tightened from 0775 to 0755.`;

  const server = await startServer(home, port);
  if (PINNED_HARPER) {
    await waitFor(() => recordedPid(home) === server.pid, "the server's own record");
    expect(times(server.log(), line), server.log()).toBe(1);
    expect(modeOf(dataDir)).toBe("755");
    // As 0.64.0 left a running server: its record, in a directory it did not change.
    chmodSync(dataDir, 0o775);
    writeFileSync(recordPath(home), `${JSON.stringify({ ...JSON.parse(readFileSync(recordPath(home), "utf-8")), flairVersion: "0.64.0" }, null, 2)}\n`);
  } else {
    expect(server.log()).toContain("Harper manifest version does not match the Flair pin.");
    expect(recordedPid(home)).toBeNull();
    expect(modeOf(dataDir)).toBe("775");
  }
  const restarted = flair(home, "restart", ...at);
  expect(restarted.status, restarted.text).toBe(0);
  expect(times(restarted.text, line), restarted.text).toBe(1);
  // It is this process's own child, so it is gone only once this process has reaped it.
  await waitFor(() => !isAlive(server.pid), "the old server's exit");
  expect(recordedPid(home)).toBe(pidIn(home));

  // A running server without a record.
  chmodSync(dataDir, 0o775);
  renameSync(recordPath(home), join(home, "record-away.json"));
  const stopped = flair(home, "stop", ...at);
  expect(stopped.status, stopped.text).toBe(0);
  expect(times(stopped.text, line), stopped.text).toBe(1);
  expect(modeOf(dataDir)).toBe("755");
  expect(await answers(port)).toBe(false);

  chmodSync(dataDir, 0o775);
  const first = flair(home, "start", ...at);
  expect(first.status, first.text).toBe(0);
  expect(times(first.text, line), first.text).toBe(1);
  expect(recordedPid(home)).toBe(pidIn(home));
  // `flair start` ends with the operations socket's own rule for this directory.
  expect(modeOf(dataDir)).toBe("700");
  const last = flair(home, "stop", ...at);
  expect(last.status, last.text).toBe(0);
  expect(last.text).not.toContain("tightened");
}, 900_000);

test("behind a linked flair home the mode stays, each command names cause and remedy, and the remedy needs no restart", async () => {
  const home = join(scratch, "linked");
  mkdirSync(join(scratch, "disk"));
  mkdirSync(home);
  symlinkSync(join(scratch, "disk"), join(home, ".flair"));
  installHarper(home);
  const real = join(scratch, "disk", "data");
  const port = await freePort();
  const at = ["--port", String(port)];
  const cause = `data directory ${real} is group-writable, so Flair keeps no process record there. Run chmod g-w ${real}; the server needs no restart`;

  const server = await startServer(home, port);
  for (const verb of ["stop", "restart", "start"]) {
    const refused = flair(home, verb, ...at);
    expect(refused.status, refused.text).toBe(1);
    expect(refused.text).toContain(cause);
  }
  // `flair doctor` names the directory as it is configured.
  expect(flair(home, "doctor", ...at).text).toContain(cause.replaceAll(real, join(home, ".flair", "data")));
  expect(modeOf(real)).toBe("775");
  expect(recordedPid(home)).toBeNull();
  expect(server.log()).not.toContain("tightened");
  expect(await answers(port)).toBe(true);

  expect(spawnSync("chmod", ["g-w", real], { timeout: 10_000 }).status).toBe(0);
  const stopped = flair(home, "stop", ...at);
  expect(stopped.status, stopped.text).toBe(0);
  expect(stopped.text).toContain(`Flair stopped (daemon, pid ${server.pid}`);
  expect(await answers(port)).toBe(false);
}, 900_000);
