/**
 * flair#3641: `flair status` asks the service manager about the REM nightly itself, for the instance
 * of this machine only. Drives the real actions with bound fakes, and the real CLI where the port
 * matters: no Harper, network or service manager. mock.module is process-global, hence unit-isolated.
 */
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeServiceManager } from "../helpers/fake-launchctl.ts";
import { tempDir } from "../helpers/temp-dir.ts";

let asked = 0;
let active: boolean | null | Error = true;
/** The address in the job file, when it is known. */
let instance: string | undefined;
mock.module("../../src/rem/scheduler.js", () => ({
  schedulerStatus: () => {
    asked++;
    if (active instanceof Error) throw active;
    return { active, instance };
  },
}));
mock.module("../../src/version-check.js", () => ({
  checkVersion: async () => ({}), formatVersionNudge: () => null, FLAIR_PKG_NAME: "fixture",
}));
mock.module("../../src/lib/npm-registry.js", () => ({ resolveRegistryNotice: async () => ({}) }));

const { Command } = await import("commander");
const { bindCli, register } = await import("../../src/commands/status.ts");

const NOW = Date.parse("2026-12-26T12:00:00Z");
const HERE = "http://127.0.0.1:9926";
const LATE = "nightly REM hasn't run in >48h";
const UNKNOWN = "unknown (check on its host: flair rem nightly status)";
const VIEWS = [[], ["deep"], ["rem"]];
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const env = Object.fromEntries(["FLAIR_TARGET", "FLAIR_OUTPUT"].map((key) => [key, process.env[key]]));

beforeEach(() => {
  asked = 0;
  active = true;
  instance = undefined;
  delete process.env.FLAIR_TARGET;
  setSystemTime(NOW);
});
afterEach(() => {
  setSystemTime();
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

async function status(args: string[], opts: { baseUrl?: string; port?: number; rem?: object | null; detail?: object | null } = {}): Promise<string> {
  const rem = opts.rem === undefined ? { nightlyEnabled: null, lastNightlyAt: hoursAgo(1), pendingCandidates: 0 } : opts.rem;
  const healthData = opts.detail === undefined ? { warnings: [{ level: "info", message: "from the server" }], rem } : opts.detail;
  bindCli({
    fetchHealthDetail: async () => ({ healthy: true, baseUrl: opts.baseUrl ?? HERE, healthData }),
    humanBytes: (n: number) => String(n), relativeTime: () => "t",
    resolveSigningAgentId: () => ({ agentId: undefined, source: "none" }),
    sortSoulKeyEntries: () => [], defaultDataDir: () => "/fixture/data",
    readHarperConfig: () => null, readPortFromConfig: () => null, __pkgVersion: "fixture",
    resolveHttpPort: () => opts.port ?? 9926, assessInstallTree: () => null, credentialOpsUrl: () => undefined,
  });
  const program = new Command();
  register(program);
  process.env.FLAIR_OUTPUT = "human"; // only --json selects JSON here
  const out: string[] = [];
  const capture = spyOn(console, "log").mockImplementation((...items: unknown[]) => { out.push(items.map(String).join(" ")); });
  try {
    await program.parseAsync(["status", ...args], { from: "user" });
  } finally {
    capture.mockRestore();
  }
  return out.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

const nightly = (text: string) => /^\s*Nightly:?\s+(.*?)\s*$/m.exec(text)?.[1];

test.each([[true, "enabled"], [false, "disabled"], [null, UNKNOWN]] as const)("the service manager answers %p: every view says %p, JSON too", async (answer, text) => {
  active = answer;
  for (const args of VIEWS) {
    for (const server of [false, null]) {
      // A new object each time, because the command writes its answer into it.
      const rem = () => ({ nightlyEnabled: server, lastNightlyAt: hoursAgo(1), pendingCandidates: 0 });
      expect(nightly(await status(args, { rem: rem() })), args.join()).toBe(text);
      expect(JSON.parse(await status([...args, "--json"], { rem: rem() })).rem.nightlyEnabled, args.join()).toBe(answer);
    }
  }
  expect(asked).toBe(12);
});

test.each([
  ["a remote instance", { baseUrl: "https://hub.example:9926" }, []],
  ["another port of this machine", { baseUrl: "http://127.0.0.1:19926" }, []],
  ["--target with a loopback URL", {}, ["--target", HERE]],
] as const)("%s is not asked for: the server's answer stays", async (_what, opts, more) => {
  for (const args of VIEWS) expect(nightly(await status([...args, ...more], opts)), args.join()).toBe(UNKNOWN);
  expect(asked).toBe(0);
});

test("FLAIR_TARGET with a loopback URL is not asked for", async () => {
  process.env.FLAIR_TARGET = HERE;
  expect(nightly(await status([]))).toBe(UNKNOWN);
  expect(asked).toBe(0);
});

test("without REM data nothing is asked, and when schedulerStatus throws the server's answer stays", async () => {
  for (const opts of [{ rem: null }, { detail: null }]) expect(nightly(await status([], opts))).toBeUndefined();
  expect(asked).toBe(0);
  active = new Error("unsupported platform");
  const output = await status([], { rem: { nightlyEnabled: true, lastNightlyAt: hoursAgo(72) } });
  expect(nightly(output)).toBe("enabled");
  expect(output).not.toContain(LATE);
  expect(asked).toBe(1);
});

test("an active nightly whose last run is older than 48 h is a warning beside the server's", async () => {
  const cases: Array<[boolean | null, string | null, boolean]> = [
    [true, hoursAgo(49), true], [true, hoursAgo(48), false], [true, null, false], [true, "not a time", false],
    [false, hoursAgo(49), false], [null, hoursAgo(49), false],
  ];
  for (const [answer, lastNightlyAt, late] of cases) {
    active = answer;
    const what = JSON.stringify({ answer, lastNightlyAt });
    const rem = () => ({ nightlyEnabled: false, lastNightlyAt, pendingCandidates: 1 });
    const plain = await status([], { rem: rem() });
    expect(plain.split(LATE).length - 1, what).toBe(late ? 1 : 0);
    // The header has the warning sign for a warning, and not for the server's note alone.
    expect(plain.split("\n")[0], what).toContain(late ? "⚠" : "✓");
    expect(plain, what).toContain(`Warnings  (${late ? 2 : 1})`);
    expect((await status(["deep"], { rem: rem() })).includes(`⚠ ${LATE}`), what).toBe(late);
    for (const args of [["--json"], ["deep", "--json"]]) {
      expect(JSON.parse(await status(args, { rem: rem() })).warnings, what).toEqual([
        { level: "info", message: "from the server" }, ...(late ? [{ level: "warn", message: LATE }] : []),
      ]);
    }
  }
});

test("the 48 h warning stays with --agent, and comes when the server sent no list of warnings", async () => {
  const rem = () => ({ nightlyEnabled: false, lastNightlyAt: hoursAgo(72) });
  expect(await status(["--agent", "nightly"], { detail: { rem: rem(), warnings: [], agents: { perAgent: [] } } })).toContain(LATE);
  expect(await status([], { detail: { rem: rem() } })).toContain(LATE);
  expect(await status([], { detail: { rem: rem(), warnings: { message: "not a list" } } })).toContain(LATE);
});

const ended = (status: string) => `Last REM nightly: ${status}. See why on its host: flair rem nightly status`;
const REMOTE = "https://hub.example:9926";
const FROM_SERVER = { level: "info", message: "from the server" };
/** The "Last nightly" line of each view for a run an hour ago, with this end. */
const lastNightly = (end: string) => [`Last nightly 1h ago${end}`, `Last nightly: t (${hoursAgo(1)})${end}`, `Last nightly 1h ago (${hoursAgo(1)})${end}`];
const lineOf = (output: string) => output.split("\n").find((line) => /^\s*Last nightly/.test(line))?.trim().replace(/\s+/g, " ");

test.each([
  ["completed", false], ["paused", false], ["failed", true], ["unresolved", true], ["refused", true],
] as const)("a last run that is %p is named on the line of each view, with a warning: %p (flair#3652)", async (word, warns) => {
  const rem = () => ({ nightlyEnabled: null, lastNightlyAt: hoursAgo(1), lastNightlyStatus: word });
  const warnings = [FROM_SERVER, ...(warns ? [{ level: "warn", message: ended(word) }] : [])];
  for (const [i, args] of VIEWS.entries()) {
    const output = await status(args, { rem: rem() });
    expect(lineOf(output), args.join()).toBe(lastNightly(`, ${word}`)[i]);
    expect(output.includes(`⚠ ${ended(word)}`), args.join()).toBe(warns && args[0] !== "rem");
    const json = JSON.parse(await status([...args, "--json"], { rem: rem() }));
    expect(json.rem.lastNightlyStatus, args.join()).toBe(word);
    if (args[0] !== "rem") expect(json.warnings, args.join()).toEqual(warnings);
  }
  expect((await status([], { rem: rem() })).split("\n")[0]).toContain(warns ? "⚠" : "✓");
});

test("the warning about the last run comes unless the nightly is reported as disabled, after the 48 h warning, and stays with --agent (flair#3652)", async () => {
  const cases: Array<[boolean | null | Error, string, boolean | null, boolean]> = [
    [true, HERE, null, true], [null, HERE, null, true], [false, HERE, null, false], [new Error("unsupported platform"), HERE, null, true],
    [true, REMOTE, null, true], [true, REMOTE, false, false],
  ];
  for (const [answer, baseUrl, server, expected] of cases) {
    active = answer;
    const { warnings } = JSON.parse(await status(["--json"], { baseUrl, rem: { nightlyEnabled: server, lastNightlyAt: hoursAgo(1), lastNightlyStatus: "failed" } }));
    expect(warnings, `${answer} ${baseUrl} ${server}`).toEqual([FROM_SERVER, ...(expected ? [{ level: "warn", message: ended("failed") }] : [])]);
  }
  active = true;
  const rem = { nightlyEnabled: null, lastNightlyAt: hoursAgo(72), lastNightlyStatus: "failed" };
  expect(JSON.parse(await status(["--json"], { rem })).warnings.map((w: any) => w.message)).toEqual([FROM_SERVER.message, LATE, ended("failed")]);
  expect(await status(["--agent", "nightly"], { detail: { rem, warnings: [], agents: { perAgent: [] } } })).toContain(ended("failed"));
});

const HERE_HTTPS = "https://127.0.0.1:9926";
/** A nightly that failed 72 hours ago: both warnings come when it is this instance's. */
const FAILED = { nightlyEnabled: null, lastNightlyAt: hoursAgo(72), lastNightlyStatus: "failed", pendingCandidates: 0 };

test.each([
  ["http://127.0.0.1:9926", HERE, 9926], ["http://localhost:9926", HERE, 9926], ["http://[::1]:9926", HERE, 9926], ["https://localhost:9926", HERE, 9926],
  ["http://127.0.0.1:9926", "http://[::1]:9926", 9926], ["http://localhost", "http://127.0.0.1:80", 80], ["https://localhost", "https://127.0.0.1:443", 443],
  ["https://localhost:80", "http://127.0.0.1:80", 80], ["http://localhost:443", "https://127.0.0.1:443", 443],
])("a job for %p is the job of the instance at %p: the output is the same as when the address is not known (flair#3653)", async (address, baseUrl, port) => {
  for (const args of VIEWS.flatMap((view) => [view, [...view, "--json"]])) {
    instance = undefined;
    const before = await status(args, { baseUrl, port, rem: { ...FAILED } });
    instance = address;
    expect(await status(args, { baseUrl, port, rem: { ...FAILED } }), args.join()).toBe(before);
    if (args.at(-1) === "--json") expect(JSON.parse(before).rem, args.join()).toEqual({ ...FAILED, nightlyEnabled: true });
    else expect(nightly(before), args.join()).toBe("enabled");
  }
});

test.each([
  ["http://127.0.0.1:20641", HERE, false], ["http://localhost", HERE, false], ["http://[::1]:19926", HERE, false],
  ["https://127.0.0.1:20641", HERE, null], ["http://192.0.2.5:9926", HERE, null], ["http://127.0.0.1.example:9926", HERE, null],
  ["https://hub.example:9926", HERE, null], ["http://hub.example", HERE, null], ["https://hub.example", HERE, null],
  ["https://localhost", HERE_HTTPS, false], ["http://localhost", HERE_HTTPS, null], ["http://hub.example", HERE_HTTPS, null], ["https://hub.example", HERE_HTTPS, null],
  ["https://localhost", "http://127.0.0.1:80", null], ["http://localhost", "https://127.0.0.1:443", null],
] as const)("an active job for %p, another address than the instance at %p: every view names it, and nightlyEnabled is %p (flair#3653)", async (address, baseUrl, enabled) => {
  instance = address;
  const port = Number(baseUrl.split(":")[2]);
  const warnings = [FROM_SERVER, ...(enabled === null ? [{ level: "warn", message: ended("failed") }] : [])];
  for (const [i, args] of VIEWS.entries()) {
    const output = await status(args, { baseUrl, port, rem: { ...FAILED } });
    expect(nightly(output), args.join()).toBe(`enabled for ${address}`);
    expect(lineOf(output), args.join()).toBe([undefined, `Last nightly: t (${hoursAgo(72)}), failed`, `Last nightly 3d ago (${hoursAgo(72)}), failed`][i]);
    expect(output, args.join()).not.toContain(LATE);
    expect(output.includes("no recent complete distillation observed"), args.join()).toBe(enabled === null);
    const json = JSON.parse(await status([...args, "--json"], { baseUrl, port, rem: { ...FAILED } }));
    expect(json.rem, args.join()).toEqual({ ...FAILED, nightlyEnabled: enabled, nightlyInstance: address });
    if (args[0] !== "rem") expect(json.warnings, args.join()).toEqual(warnings);
  }
});

test.each([[false, "disabled"], [null, UNKNOWN]] as const)("a job for another address, and the service manager answers %p: every view says %p, and no address (flair#3653)", async (answer, text) => {
  active = answer;
  instance = "http://127.0.0.1:20641";
  for (const args of VIEWS) {
    expect(nightly(await status(args)), args.join()).toBe(text);
    const { rem } = JSON.parse(await status([...args, "--json"]));
    expect(rem.nightlyEnabled, args.join()).toBe(answer);
    expect(rem, args.join()).not.toHaveProperty("nightlyInstance");
  }
});

test.each([
  ["a remote instance", REMOTE, true, undefined], ["a job for this instance", HERE, true, HERE], ["a job for another address", HERE, true, "http://127.0.0.1:20641"],
  ["a job that is not known", HERE, true, undefined], ["a job that is not active", HERE, false, "http://127.0.0.1:20641"], ["no answer from the service manager", HERE, null, "http://127.0.0.1:20641"],
  ["a lookup that throws", HERE, new Error("unsupported platform"), undefined],
] as const)("%s: a nightlyInstance in the server's answer changes nothing in the output (flair#3653)", async (_what, baseUrl, answer, address) => {
  active = answer;
  instance = address;
  for (const args of VIEWS.flatMap((view) => [view, [...view, "--json"]])) {
    const without = await status(args, { baseUrl, rem: { ...FAILED } });
    for (const nightlyInstance of ["https://user:secret@hub.example/private?q=1#frag", { toString: null }, 5]) {
      expect(await status(args, { baseUrl, rem: { ...FAILED, nightlyInstance } }), JSON.stringify([args, nightlyInstance])).toBe(without);
    }
  }
});

test("no status from the server, or a word that is not known here: the human output has no trace of it, and --json has the server's value (flair#3652)", async () => {
  for (const [i, args] of VIEWS.entries()) {
    const rem = { nightlyEnabled: null, lastNightlyAt: hoursAgo(1), pendingCandidates: 0 };
    const before = await status(args, { rem: { ...rem } });
    expect(lineOf(before)).toBe(lastNightly("")[i]);
    for (const value of [undefined, null, "dry-run", "Failed", "failed\x1b[31m", 5, ["failed"]]) {
      expect(await status(args, { rem: { ...rem, lastNightlyStatus: value } }), JSON.stringify([args, value])).toBe(before);
    }
    const at = hoursAgo(1);
    for (const sent of [{}, { lastNightlyStatus: null }, { lastNightlyStatus: "gone" }, { lastNightlyStatus: ["failed"] }]) {
      const json = JSON.parse(await status([...args, "--json"], { baseUrl: REMOTE, rem: { nightlyEnabled: null, lastNightlyAt: hoursAgo(1), ...structuredClone(sent) } }));
      expect(json.rem, JSON.stringify([args, sent])).toStrictEqual({ nightlyEnabled: null, lastNightlyAt: at, ...sent });
      if (args[0] !== "rem") expect(json.warnings).toEqual([FROM_SERVER]);
    }
  }
});

test.each([[null, 1], [false, 0]] as const)("a remote instance that reports %p for the nightly: %p warnings, and the detailed views name the status (flair#3652)", async (nightlyEnabled, count) => {
  for (const [i, args] of VIEWS.entries()) {
    const rem = () => ({ nightlyEnabled, lastNightlyAt: hoursAgo(1), lastNightlyStatus: "failed" });
    const output = await status(args, { baseUrl: REMOTE, rem: rem() });
    expect(lineOf(output), args.join()).toBe(i === 0 ? undefined : lastNightly(", failed")[i]);
    expect(output.split(ended("failed")).length - 1, args.join()).toBe(args[0] === "rem" ? 0 : count);
    if (i === 0) expect(output).toContain(`Warnings  (${1 + count})`);
    if (args[0] !== "rem") expect(JSON.parse(await status([...args, "--json"], { baseUrl: REMOTE, rem: rem() })).warnings, args.join()).toHaveLength(1 + count);
  }
  expect(asked).toBe(0);
});

test.each([undefined, "failed"])("a remote instance with an unknown nightly, a last run 72 h ago and the status %p gives no 48 h warning (flair#3652)", async (word) => {
  const rem = () => ({ nightlyEnabled: null, lastNightlyAt: hoursAgo(72), ...(word && { lastNightlyStatus: word }) });
  const warnings = [FROM_SERVER, ...(word ? [{ level: "warn", message: ended(word) }] : [])];
  const shown = warnings.map(({ level, message }) => `  ${level === "warn" ? "⚠" : "ℹ"} ${message}`).join("\n");
  for (const args of [[], ["deep"]]) {
    const output = await status(args, { baseUrl: REMOTE, rem: rem() });
    expect(/Warnings .*\n([^]*?)(\n\n|$)/.exec(output)?.[1], args.join()).toBe(shown);
    expect(JSON.parse(await status([...args, "--json"], { baseUrl: REMOTE, rem: rem() })).warnings, args.join()).toEqual(warnings);
  }
  expect(await status(["rem"], { baseUrl: REMOTE, rem: rem() })).not.toContain("⚠");
  expect(asked).toBe(0);
});

test("no \"Last nightly\" line without a time; the warning still names the status (flair#3652)", async () => {
  for (const args of VIEWS) {
    const output = await status(args, { rem: { nightlyEnabled: null, lastNightlyAt: null, lastNightlyStatus: "failed" } });
    expect(lineOf(output), args.join()).toBeUndefined();
    expect(output.includes(ended("failed")), args.join()).toBe(args[0] !== "rem");
  }
});

test("a time that is not text gives no 48 h warning (flair#3652)", async () => {
  for (const lastNightlyAt of [0, 5]) expect(await status([], { rem: { nightlyEnabled: null, lastNightlyAt } })).not.toContain(LATE);
});

test("`flair status rem` without a REM state from the server says so", async () => {
  for (const opts of [{ rem: null }, { detail: null }]) {
    expect(await status(["rem"], opts)).toBe("REM  unknown (the server gave no REM state)");
  }
});

// The port that ~/.flair/config.yaml names below.
const PORT = "20641";
test.each([
  ["--port with the default HTTP port", ["--port", "80"], {}, true],
  ["FLAIR_URL with the default HTTPS port", [], { FLAIR_URL: "https://localhost:443" }, true],
  ["FLAIR_URL", [], { FLAIR_URL: "http://127.0.0.1:20642" }, true],
  ["--url with the resolved port", ["--url", `http://localhost:${PORT}`], {}, true],
  ["--url with another port", ["--url", "http://127.0.0.1:20642"], {}, false],
  ["--url with the default port of the other protocol", ["--port", "80", "--url", "https://localhost"], {}, false],
  ["an empty --target", ["--target", "", "--port", PORT], {}, true],
  ["an empty FLAIR_TARGET", [], { FLAIR_TARGET: "" }, true],
] as const)("the real CLI: %s", async (_what, args, env, expected) => {
  const home = tempDir("status-3641-");
  mkdirSync(join(home, ".flair", "keys"), { recursive: true });
  writeFileSync(join(home, ".flair", "keys", "agent-a.key"), Buffer.alloc(32, 7), { mode: 0o600 });
  writeFileSync(join(home, ".flair", "config.yaml"), `port: ${PORT}\n`);
  // Answers /Health and /HealthDetail inside the CLI, so nothing is sent to any of these ports.
  const preload = join(home, "answers.cjs");
  writeFileSync(preload, `globalThis.fetch = async (input) => {
    if (!/\\/Health(Detail)?$/.test(String(input))) throw new Error("offline fixture");
    return Response.json({ ok: true, rem: { nightlyEnabled: false } });
  };`);
  const manager = installFakeServiceManager("status-3641-manager-");
  const cli = Bun.spawnSync(["bun", "--preload", preload, join(import.meta.dir, "..", "..", "src", "cli.ts"), "status", ...args], {
    cwd: home, stdout: "pipe", stderr: "pipe", timeout: 30_000,
    env: { HOME: home, PATH: `${manager.pathEntry}:${process.env.PATH}`, TMPDIR: home, FLAIR_OUTPUT: "human", FLAIR_AGENT_ID: "agent-a", ...env },
  });
  const output = cli.stdout.toString() + cli.stderr.toString();
  expect(nightly(output.replace(/\x1b\[[0-9;]*m/g, "")), output).toBeDefined();
  expect(manager.invocations().filter((call) => /flair[.-]rem[.-]nightly/.test(call)).length, output).toBe(expected ? 1 : 0);
  manager.assertClear();
}, 40_000);
