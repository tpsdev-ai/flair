/**
 * flair#3629, flair#3641, flair#3653: what `/HealthDetail` and `flair status` say about the REM nightly driver, with
 * a real Harper and a stand-in for `launchctl` and `systemctl` first on PATH, for Harper and for the CLI.
 * By default Harper starts only `npm` and `node` for a component, so whether an installed driver is active
 * is unknown to the server. `flair status` asks itself, for the instance of this machine and not with `--target`.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime.js";
import { runNightlyCycle } from "../../src/rem/runner.ts";
import { enableScheduler } from "../../src/rem/scheduler.ts";

const CLI = join(import.meta.dirname, "..", "..", "dist", "cli.js");
const LINUX = platform() === "linux";
const QUESTION = LINUX
  ? "systemctl --user is-active flair-rem-nightly.timer"
  : `launchctl print gui/${process.getuid?.() ?? ""}/dev.flair.rem.nightly`;

const UNKNOWN = "Nightly unknown (check on its host: flair rem nightly status)";

let harper: HarperInstance;
let manager: string;
let files: string[];

const calls = () => readFileSync(join(manager, "calls.log"), "utf8").split("\n").filter(Boolean);

function answers(stdout: string, stderr: string, code: number): void {
  writeFileSync(join(manager, "stdout"), stdout);
  writeFileSync(join(manager, "stderr"), stderr);
  writeFileSync(join(manager, "code"), `${code}\n`);
}
const noAnswer = () => LINUX
  ? answers("", "Failed to connect to bus: No medium found\n", 1)
  : answers("", "Bad request.\nCould not find domain for user gui: 501\n", 112);
const notActive = () => LINUX
  ? answers("inactive\n", "", 3)
  : answers("", "Bad request.\nCould not find service in domain\n", 113);
const active = () => LINUX ? answers("active\n", "", 0) : answers("state = waiting\n", "", 0);

async function health(): Promise<{ rem: Record<string, unknown>; warnings: string[] }> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, {
    headers: { Authorization: "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64") },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  return { rem: body.rem, warnings: body.warnings.map((w: any) => w.message).filter((m: string) => m.includes("REM nightly")) };
}

/** The output of the CLI, in the home that Harper has. */
async function cli(args: string[]): Promise<string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(FLAIR|HDB|HARPER)_/.test(key)) env[key] = value;
  const home = harper.installDir;
  Object.assign(env, {
    HOME: home, PATH: `${manager}:${env.PATH}`, NO_COLOR: "1", FLAIR_OUTPUT: "human",
    FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OPS_PORT: new URL(harper.opsURL).port,
  });
  const child = spawn(nodeBin({ env, cwd: home }), [CLI, ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  await new Promise((done) => child.on("close", done));
  return out;
}

/** The output of `flair status <args>`, and what it says about the nightly driver. */
async function status(args: string[]): Promise<{ out: string; nightly: string }> {
  const out = await cli(["status", ...args]);
  const lines = out.split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => l.startsWith("Nightly "));
  expect(lines, out).toHaveLength(1);
  return { out, nightly: lines[0]! };
}
const here = () => status(["--port", new URL(harper.httpURL).port]);

beforeAll(async () => {
  ensureCliBuild();
  manager = mkdtempSync(join(tmpdir(), "flair-3629-manager-"));
  for (const name of ["launchctl", "systemctl"]) {
    writeFileSync(join(manager, name), [
      "#!/bin/sh",
      'cd "${0%/*}" || exit 64',
      `printf '%s\\n' "${name} $*" >> calls.log`,
      "/bin/cat stdout; /bin/cat stderr >&2; read -r code < code; exit $code",
      "",
    ].join("\n"));
    chmodSync(join(manager, name), 0o755);
  }
  notActive();
  harper = await startHarper({ serverEnv: { PATH: `${manager}:${process.env.PATH}` } });
  files = LINUX
    ? ["timer", "service"].map((kind) => join(harper.installDir, ".config", "systemd", "user", `flair-rem-nightly.${kind}`))
    : [join(harper.installDir, "Library", "LaunchAgents", "dev.flair.rem.nightly.plist")];
}, 240_000);

beforeEach(() => {
  writeFileSync(join(manager, "calls.log"), "");
  for (const path of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "placeholder\n");
  }
});

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (manager) rmSync(manager, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

test.each([
  ["gives no answer that can be read", noAnswer, UNKNOWN],
  ["says that the driver is not active", notActive, "Nightly disabled"],
  ["says that the driver is active", active, "Nightly enabled"],
] as const)("the service manager %s: only `flair status` on this machine asks and tells", async (_what, answer, told) => {
  answer();
  const { rem, warnings } = await health();
  expect(rem.nightlyEnabled).toBeNull();
  expect(warnings).toEqual([]);
  expect((await status(["--target", harper.httpURL])).nightly).toBe(UNKNOWN);
  expect(calls()).not.toContain(QUESTION);
  expect((await here()).nightly).toBe(told);
  expect(calls()).toContain(QUESTION);
}, 180_000);

test("a driver that is loaded without its files: the server says no, `flair status` says enabled", async () => {
  active();
  for (const path of files) rmSync(path);
  expect(await health()).toMatchObject({ rem: { nightlyEnabled: false }, warnings: [] });
  expect((await here()).nightly).toBe("Nightly enabled");
}, 180_000);

test("only the driver's shim is left and no answer can be read: the server says no, `flair status` says unknown", async () => {
  noAnswer();
  for (const path of files) rmSync(path);
  const shim = join(harper.installDir, ".flair", "bin", "flair-rem-nightly");
  mkdirSync(dirname(shim), { recursive: true });
  writeFileSync(shim, "placeholder\n");
  try {
    expect((await health()).rem.nightlyEnabled).toBe(false);
    expect((await here()).nightly).toBe(UNKNOWN);
  } finally {
    rmSync(shim);
  }
}, 180_000);

test("the last run is 3 days ago, in a line that the nightly runner wrote: a warning for an active driver only", async () => {
  const runAt = new Date(Date.now() - 3 * 24 * 3_600_000);
  const logPath = join(harper.installDir, ".flair", "logs", "rem-nightly.jsonl");
  await runNightlyCycle({ agentId: "agent-3641", flairVersion: "0.0.0", apiCall: async () => ({}), envPaused: true, logPath, nowOverride: runAt });
  expect((await health()).rem.lastNightlyAt).toBe(runAt.toISOString());
  active();
  const late = (await here()).out;
  expect(late).toContain("nightly REM hasn't run in >48h");
  expect(late).toMatch(/Last nightly\s+3d ago/);
  expect(late).toMatch(/Last nightly\s+3d ago, paused/);
  notActive();
  expect((await here()).out).not.toContain("hasn't run in >48h");
}, 180_000);

test("the last run failed: the server names it, also after a dry run that fails, `flair status` warns, and the command in the warning says why (flair#3652)", async () => {
  const home = harper.installDir;
  const runAt = new Date(Date.now() - 3_600_000);
  const run = (nowOverride: Date, dryRun: boolean) => runNightlyCycle({
    agentId: "agent-3652", flairVersion: "0.0.0", envPaused: false, pauseFlagPath: join(home, "no-pause"), logPath: join(home, ".flair", "logs", "rem-nightly.jsonl"),
    apiCall: async () => { throw new Error("no rows"); },
    healthProbe: async () => ({ ok: true, elapsedMs: 0 }), nowOverride, dryRun,
  });
  expect((await run(runAt, false)).status).toBe("failed");
  expect((await run(new Date(), true)).status).toBe("failed");
  expect((await health()).rem).toMatchObject({ lastNightlyAt: runAt.toISOString(), lastNightlyStatus: "failed" });
  active();
  const WARNING = "Last REM nightly: failed. See why on its host: flair rem nightly status";
  const { out } = await here();
  expect(out).toMatch(/Last nightly\s+1h ago, failed/);
  expect(out).toContain(WARNING);
  expect((await status(["--target", harper.httpURL])).out).toContain(WARNING);
  const why = await cli(["rem", "nightly", "status"]);
  expect(why).toContain(`  Last run:    ${runAt.toISOString()}, failed\n  Errors:\n    - memory-count: no rows\n    - soul-count: no rows\n`);
}, 180_000);

test("a job file for this instance, then one for another port: `flair status` names the other address, `flair rem nightly status` names each, also when the job is not active (flair#3653)", async () => {
  active();
  const port = new URL(harper.httpURL).port, shimPathOverride = join(harper.installDir, ".flair", "bin", "flair-rem-nightly");
  for (const [jobPort, told, enabled] of [[port, "Nightly enabled", true], ["20641", "Nightly enabled for http://localhost:20641", false]] as const) {
    enableScheduler({
      agentId: "agent-3653", flairUrl: `http://user:secret@localhost:${jobPort}/`, hour: 3, minute: 0, skipLoad: true, homeOverride: harper.installDir,
      flairBin: "/unused/flair", nodeBin: "/unused/node", shimPathOverride,
      launchdPlistOverride: files[0], systemdTimerOverride: files[0], systemdServiceOverride: files[1],
    });
    const { out, nightly } = await here();
    expect(nightly).toBe(told);
    const json = await cli(["status", "rem", "--port", port, "--json"]);
    expect(JSON.parse(json).rem).toMatchObject({ nightlyEnabled: enabled, ...(enabled ? {} : { nightlyInstance: "http://localhost:20641" }) });
    const job = await cli(["rem", "nightly", "status"]);
    expect(job).toContain(`\n  Instance:    http://localhost:${jobPort}\n  Agent:       agent-3653\n`);
    expect(out + json + job).not.toContain("secret");
  }
  notActive();
  const job = await cli(["rem", "nightly", "status"]);
  expect(job).toContain("\n  Active:      no\n");
  expect(job).toContain("\n  Instance:    http://localhost:20641\n  Agent:       agent-3653\n");
}, 180_000);
