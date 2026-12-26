/**
 * flair#3629: what `/HealthDetail` and `flair status` say about the REM nightly driver, with a real
 * Harper and a stand-in for `launchctl` and `systemctl` first on PATH, for Harper and for the CLI.
 *
 * flair#3641: Harper starts neither command, so an installed driver reads as unknown there, whatever
 * its state is. These cases record that. A fix of flair#3641 has to change what they expect of
 * `/HealthDetail`, or of `flair status`. `flair rem nightly status` asks the service manager itself.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime.js";

const CLI = join(import.meta.dirname, "..", "..", "dist", "cli.js");
const LINUX = platform() === "linux";
const QUESTION = LINUX
  ? "systemctl --user is-active flair-rem-nightly.timer"
  : `launchctl print gui/${process.getuid?.() ?? ""}/dev.flair.rem.nightly`;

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

/** The one line that `flair <args>` prints with this label. */
async function line(label: string, args: string[]): Promise<string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(FLAIR|HDB|HARPER)_/.test(key)) env[key] = value;
  const home = harper.installDir;
  Object.assign(env, { HOME: home, PATH: `${manager}:${env.PATH}`, FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human", NO_COLOR: "1" });
  const child = spawn(nodeBin({ env, cwd: home }), [CLI, ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  await new Promise((done) => child.on("close", done));
  const lines = out.split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => l.startsWith(`${label} `));
  expect(lines, out).toHaveLength(1);
  return lines[0]!;
}
const status = () => line("Nightly", ["status", "--target", harper.httpURL]);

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
  ["gives no answer that can be read", noAnswer, "Active: unknown ("],
  ["says that the driver is not active", notActive, "Active: no"],
  ["says that the driver is active", active, "Active: yes"],
] as const)("the service manager %s: unknown in Harper, and only `flair rem nightly status` has asked", async (_what, answer, told) => {
  answer();
  const { rem, warnings } = await health();
  expect(rem.nightlyEnabled).toBeNull();
  expect(warnings).toEqual([expect.stringContaining(`REM nightly driver state unknown: ${files[0]}`)]);
  expect(await status()).toBe("Nightly unknown (check on its host: flair rem nightly status)");
  expect(calls()).toEqual([]);
  expect(await line("Active:", ["rem", "nightly", "status"])).toStartWith(told);
  expect(calls()).toContain(QUESTION);
}, 180_000);

test("without its files the driver is not installed, although it can be active", async () => {
  active();
  for (const path of files) rmSync(path);
  expect(await health()).toMatchObject({ rem: { nightlyEnabled: false }, warnings: [] });
  expect(await status()).toBe("Nightly disabled");
  expect(calls()).toEqual([]);
  expect(await line("Active:", ["rem", "nightly", "status"])).toBe("Active: yes");
}, 180_000);
