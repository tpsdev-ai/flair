import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = pathToFileURL(join(ROOT, "dist/cli.js")).href;
const TCP_PROBE = pathToFileURL(join(ROOT, "dist/lib/init-tcp-probe.js")).href;
const INIT = pathToFileURL(join(ROOT, "dist/commands/init.js")).href;
const PASSWORD = "own-listener-password";

beforeAll(() => ensureCliBuild(), 120_000);

function runInit(proof: "own" | "foreign" | "other-pid" | "missing" | "declared" | "unrelated" | "sidecar-pid" | "sidecar-start" | "many", skipStart: boolean, authenticates = true, creation?: { stage: string; holder: string }) {
  const home = tempDir("iol-");
  const dataDir = join(home, "data");
  const log = join(home, "requests.jsonl");
  mkdirSync(dataDir);
  // Pin the modes a PID-file proof requires: ownedInitPidfilePid rejects a data
  // dir or hdb.pid with group/other write bits, and default create modes inherit
  // the umask (0002 yields 0775/0664).
  chmodSync(dataDir, 0o700);
  const adminPassPath = join(home, ".flair", "admin-pass");
  const originalAdminPass = Buffer.from([0x73, 0x61, 0x76, 0x65, 0x64, 0x0d, 0x0a, 0xff]);
  if (!authenticates) {
    mkdirSync(join(home, ".flair"));
    writeFileSync(adminPassPath, originalAdminPass, { mode: 0o600 });
  }
  writeFileSync(join(dataDir, "harper-config.yaml"), `rootPath: ${dataDir}\n`);
  const bin = join(home, "node_modules/harper/dist/bin");
  mkdirSync(bin, { recursive: true });
  const entry = join(bin, "harper.js");
  writeFileSync(entry, "console.log('ready'); setTimeout(() => {}, 60000);\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, FLAIR_ADMIN_PASS: PASSWORD });
  const script = `
    import { mock } from "bun:test";
    import { spawn } from "node:child_process";
    import { appendFileSync, writeFileSync } from "node:fs";
    import { once } from "node:events";
    const tcp = await import(${JSON.stringify(TCP_PROBE)});
    mock.module(${JSON.stringify(TCP_PROBE)}, () => ({ ...tcp, localPortState: async () => "listening" }));
    const child = spawn("node", ${JSON.stringify(proof === "unrelated" ? ["-e", "console.log('ready'); setTimeout(() => {}, 60000)"] : [entry, "run", "."])}, { stdio: ["ignore", "pipe", "ignore"] });
    await once(child.stdout, "data");
    try {
      if (${proof !== "missing" && proof !== "declared"}) writeFileSync(${JSON.stringify(join(dataDir, "hdb.pid"))}, String(child.pid), { mode: 0o600 });
      if (${proof === "sidecar-pid" || proof === "sidecar-start"}) writeFileSync(${JSON.stringify(join(dataDir, "flair-daemon.json"))}, JSON.stringify({ pid: ${proof === "sidecar-pid" ? "child.pid + 1" : "child.pid"}, startTimeMs: 0, port: 20991 }));
      const init = await import(${JSON.stringify(INIT)});
      const bindCli = init.bindCli;
      mock.module(${JSON.stringify(INIT)}, () => ({ ...init, bindCli: fns => bindCli({ ...fns,
        registerInitLaunchdService: async () => ({ kind: "managed", lines: [{ stream: "out", text: "already managed — unchanged" }] }),
        repointMainServiceUnit: () => ({ kind: "unchanged" }),
        proveAdminPassAgainstInstance: async () => ${authenticates ? "null" : JSON.stringify("injected credential rejection")},
        resolveInstanceServingPid: (dir, port, deps) => fns.resolveInstanceServingPid(dir, port, { ...deps,
          findListeningPids: deps?.findListeningPids ?? (() => [child.pid]),
          readCmdline: pid => pid === child.pid ? ${JSON.stringify(proof === "unrelated" ? "node -e unrelated" : `node ${entry} run .`)} : null,
          readStartSecondMs: () => Date.now(),
        }),
      }) }));
      const creation = ${JSON.stringify(creation)};
      const { provableLoopbackIo } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "test/helpers/simulated-instance-guard.ts")).href)});
      const { resetCommandInstanceGuards } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist/lib/guarded-instance-fetch.js")).href)});
      if (creation) resetCommandInstanceGuards({ io: provableLoopbackIo(), env: {} });
      let holders = [child.pid];
      const stored = new Map();
      globalThis.fetch = async (url, options = {}) => {
        const command = String(url).endsWith("/AgentAdminMutation") ? JSON.parse(options.body) : undefined;
        appendFileSync(${JSON.stringify(log)}, JSON.stringify({ command, holders, url: String(url), authorization: new Headers(options.headers).get("Authorization") }) + "\\n");
        if (command) {
          if (command.op !== creation.stage) {
            holders = [child.pid + 1];
            return Response.json({ ...command, protocol: 1, version: null, mode: "bootstrap" });
          }
          if (creation.holder === "changed") holders = [child.pid + 2];
          if (creation.holder === "multiple") holders = [child.pid, child.pid + 1];
          if (creation.holder === "unknown") holders = null;
          if (creation.holder === "populated") return Response.json({ error: "bootstrap_roster_not_empty" }, { status: 409 });
          const denied = Response.json({ error: "authentication required" }, { status: 401 });
          if (creation.holder !== "typed") denied.text = async () => { throw new Error("read interrupted"); };
          return denied;
        }
        if (options.method === "PUT") stored.set(String(url), { id: decodeURIComponent(String(url).split("/").pop()), ...JSON.parse(options.body) });
        return new Response(JSON.stringify(stored.get(String(url)) ?? {}), { status: stored.has(String(url)) || /\\/health$/i.test(String(url)) || String(url).endsWith(":20990/") ? 200 : 404 });
      };
      const { program, setOccupiedListenerLookupForTests } = await import(${JSON.stringify(CLI)});
      setOccupiedListenerLookupForTests({
        pids: port => creation ? holders : ${proof === "many" ? "[child.pid, child.pid + 1]" : proof === "other-pid" ? "port === 20990 ? [child.pid + 1] : [child.pid]" : "[child.pid]"},
        rootPath: () => ({ rootPath: ${proof === "foreign" ? '"/another/data"' : proof === "declared" ? JSON.stringify(dataDir) : "null"}, environReadable: ${proof === "foreign" || proof === "declared"} }),
      });
      process.exit = code => { throw Object.assign(new Error("fixture exit"), { exitCode: code ?? 0 }); };
      try {
        await program.parseAsync(${JSON.stringify(["init", "--data-dir", dataDir, "--port", "20991", "--ops-port", "20990", "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md", ...(skipStart ? ["--skip-start"] : []), ...(creation ? ["--agent", "local-first"] : [])])}, { from: "user" });
      } catch (error) {
        if (typeof error.exitCode !== "number") throw error;
        process.exitCode = error.exitCode;
      }
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  `;
  const result = spawnSync("bun", ["--eval", script], { cwd: ROOT, env: { ...(env), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-own-listener process fixture arguments" }, encoding: "utf8", timeout: 20_000 });
  const requests = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { ...result, home, requests, adminPassPath, originalAdminPass };
}

for (const skipStart of [false, true]) {
  test(`injected listening probe and PID matching the PID file pass the gate, skip-start=${skipStart}`, () => {
    const result = runInit("own", skipStart);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Flair initialized");
    expect(result.requests.some(r => r.authorization !== null)).toBe(!skipStart);
  }, 30_000);

  for (const proof of ["foreign", "other-pid", "missing", "declared", "unrelated", "sidecar-pid", "sidecar-start", "many"] as const) {
    test(`injected ${proof} listener fixture, skip-start=${skipStart}`, () => {
      const result = runInit(proof, skipStart);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("attribution to this data directory was not confirmed");
      expect(result.requests.length).toBeGreaterThan(0);
      expect(result.requests.every(r => r.authorization === null)).toBe(true);
      expect(existsSync(join(result.home, ".flair", "admin-pass"))).toBe(false);
    }, 30_000);
  }
}

test("a rejected injected credential preserves admin-pass bytes", () => {
  const result = runInit("own", true, false);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("injected credential rejection");
  expect(readFileSync(result.adminPassPath)).toEqual(result.originalAdminPass);
}, 30_000);

for (const stage of ["prepare", "insertAgent"]) {
  for (const holder of ["typed", "stable", "changed", "multiple", "unknown", "populated"]) {
    test(`local bootstrap ${stage} 401 or roster refusal (${holder})`, () => {
      const result = runInit("own", false, true, { stage, holder });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(1);
      const commands = result.requests.filter(r => r.command);
      expect(commands.map(r => r.command.op), out).toEqual(stage === "prepare" ? ["prepare"] : ["prepare", "insertAgent"]);
      expect(commands[0].command.for).toBe("bootstrap");
      if (stage === "insertAgent") expect(commands[1].command.mode).toBe("bootstrap");
      expect(existsSync(join(result.home, ".flair", "keys", "local-first.key"))).toBe(stage === "insertAgent");
      expect(out).not.toContain("initialized successfully");
      if (holder === "populated") {
        expect(out).toContain("bootstrap_roster_not_empty");
        expect(out).toContain("flair agent add");
        return;
      }
      expect(out).toContain("HTTP 401");
      expect(out.includes("could not confirm")).toBe(holder !== "typed");
      const pid = commands.at(-1).holders[0];
      const attribution = holder === "stable" || holder === "typed" ? `, pid ${pid}` : "";
      expect(out).toContain(`Port 20991${attribution}: admin authentication failed.`);
      expect(out).not.toContain("flair stop");
      expect(out).not.toMatch(/\bkill \d+/);
    }, 30_000);
  }
}
