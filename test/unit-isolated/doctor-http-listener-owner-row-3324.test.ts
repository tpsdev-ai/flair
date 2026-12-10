/**
 * doctor-http-listener-owner-row-3324.test.ts — flair#3324 slice 3a.
 *
 * Drives the REAL `flair doctor` action through its `bindCli` seam. Only the
 * read-only expected-pid binding and the HTTP listener-table/TCP seams are
 * fixtures; doctor's row, decision, rendering and issue accounting are real.
 * Isolation: HOME and cwd are a scratch directory, PATH holds only stubs, and
 * every fetch is answered in this file.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoctorCli } from "../../src/commands/doctor.ts";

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
process.env.PATH = bin;

const dataDir = join(home, ".flair");
mkdirSync(dataDir, { recursive: true });

function liveProcess(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("fixture process has no pid");
  return child.pid;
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

type Scenario = {
  /** What the expected-pid binding answers. */
  expected: { kind: "verified"; pid: number } | { kind: "unverified"; reason: string };
  /** Sockets on the probed port. */
  sockets: Array<{ port: number; pid: number; address: string; family: 4 | 6 }>;
  connect: "refused" | "accepted" | "unverified";
  /** Answer /Health 2xx instead of the usual non-2xx. */
  healthy?: boolean;
  fix?: boolean;
};

let scenario: Scenario = { expected: { kind: "verified", pid: OWN }, sockets: [], connect: "refused" };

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
    resolveExpectedHttpOwnerPid: () => scenario.expected,
    resolveHttpPort: () => FINAL,
    verifyDoctorRosterInstance: async () => ({ kind: "not-run", reason: "fixture: no credential", remedy: "fixture remedy" }),
    restartFlair: async () => {},
    resolveOpsPort: () => 0,
    verifyAuditLog: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    verifySemanticSearch: async () => ({ state: "skipped", reason: "fixture", detail: "fixture" }),
    __pkgVersion: "0.0.0",
  } as DoctorCli;
}

async function runDoctor(s: Scenario): Promise<{ output: string; exit: number | undefined }> {
  scenario = s;
  writeFileSync(join(dataDir, "hdb.pid"), `${liveProcess()}\n`);
  owner.setHttpListenerOwnerReadForTests(() => ({ kind: "sockets", sockets: s.sockets }));
  owner.setHttpListenerOwnerConnectForTests(async () => s.connect);
  const lines: string[] = [];
  let exit: number | undefined;
  const spies = [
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
  doctor.bindCli(bindings());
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
  return { output: lines.join("\n"), exit };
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
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "verified", pid: OWN },
      sockets: [{ port: FINAL, pid: foreignPid, address: "127.0.0.1", family: 4 }],
      connect: "refused",
    });
    expect(r.output).toContain(`✗ HTTP listener owner: HTTP port ${FINAL} is held by process ${foreignPid}`);
    expect(r.output).not.toContain("command unavailable");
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

  test("missing identity and an unverified probe are WARN rows carrying the reason", async () => {
    const pass = await runDoctor({ expected: { kind: "verified", pid: OWN }, sockets: [ownSocket], connect: "refused" });
    const r = await runDoctor({
      expected: { kind: "unverified", reason: "SENTINEL-3324-identity" },
      sockets: [],
      connect: "unverified",
    });
    expect(r.output).toContain("⚠ HTTP listener owner: could not verify");
    expect(r.output).toContain("SENTINEL-3324-identity");
    expect(issueCount(r.output)).toBe(issueCount(pass.output));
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
});
