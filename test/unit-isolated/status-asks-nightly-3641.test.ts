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
mock.module("../../src/rem/scheduler.js", () => ({
  schedulerStatus: () => {
    asked++;
    if (active instanceof Error) throw active;
    return { active };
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
  delete process.env.FLAIR_TARGET;
  setSystemTime(NOW);
});
afterEach(() => {
  setSystemTime();
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

async function status(args: string[], opts: { baseUrl?: string; rem?: object | null; detail?: object | null } = {}): Promise<string> {
  const rem = opts.rem === undefined ? { nightlyEnabled: null, lastNightlyAt: hoursAgo(1), pendingCandidates: 0 } : opts.rem;
  const healthData = opts.detail === undefined ? { warnings: [{ level: "info", message: "from the server" }], rem } : opts.detail;
  bindCli({
    fetchHealthDetail: async () => ({ healthy: true, baseUrl: opts.baseUrl ?? HERE, healthData }),
    humanBytes: (n: number) => String(n), relativeTime: () => "t",
    resolveSigningAgentId: () => ({ agentId: undefined, source: "none" }),
    sortSoulKeyEntries: () => [], defaultDataDir: () => "/fixture/data",
    readHarperConfig: () => null, readPortFromConfig: () => null, __pkgVersion: "fixture",
    resolveHttpPort: () => 9926, assessInstallTree: () => null, credentialOpsUrl: () => undefined,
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
