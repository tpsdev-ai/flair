import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
import { childRunning } from "../helpers/child-running.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = pathToFileURL(join(ROOT, "dist/cli.js")).href;
const TCP_PROBE = pathToFileURL(join(ROOT, "dist/lib/init-tcp-probe.js")).href;
const ATTRIBUTION = pathToFileURL(join(ROOT, "dist/lib/init-spawn-attribution.js")).href;
const INIT = pathToFileURL(join(ROOT, "dist/commands/init.js")).href;
const KEEP_ALIVE_CHILD = pathToFileURL(join(ROOT, "test/helpers/keepalive-with-parent.ts")).href;
const STOP_CHILD_ON_EXIT = pathToFileURL(join(ROOT, "test/helpers/stop-child-on-exit.ts")).href;
/** The budget the PR states for the child to be gone after its parent is killed. */
const EXIT_BUDGET_MS = 5_000;
/** Four 100 ms poll ticks of `keepAliveChildScript`. */
const ALIVE_ACROSS_MS = 400;

const started = new Set<number>();

beforeAll(() => ensureCliBuild(), 120_000);

afterEach(() => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  started.clear();
});

function fixtureEnv(home: string): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, FLAIR_ADMIN_PASS: "plain-init-password" });
  return env as Record<string, string>;
}

function listenerScript(options: {
  home: string;
  log: string;
  requests: string;
  skipStart: boolean;
  occupied: boolean;
  watch: boolean;
  selfMonitor?: boolean;
  denyCreation?: boolean;
  agent?: boolean;
  allowCreation?: boolean;
  guard?: "matching" | "foreign" | "proxy";
  switchAfter?: { path: string; method?: string; nth: number; change: "holder" | "proxy" };
}): string {
  const { home, log, requests, skipStart, occupied, watch, selfMonitor = true } = options;
  const pidFile = join(home, "keepalive-child.pid");
  const readyFile = join(home, "ready");
  return `
      import { mock } from "bun:test";
      import * as childProcess from "node:child_process";
      const realSpawn = childProcess.spawn;
    import { EventEmitter } from "node:events";
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { keepAliveChildScript } = await import(${JSON.stringify(KEEP_ALIVE_CHILD)});
      const { stopChildOnExit } = await import(${JSON.stringify(STOP_CHILD_ON_EXIT)});
      const actions = [];
      writeFileSync(${JSON.stringify(log)}, JSON.stringify(actions));
      let running = false;
      let ownChild;
      mock.module("node:child_process", () => ({ ...childProcess, spawn: (command, args, options) => {
        actions.push(args[1]);
        writeFileSync(${JSON.stringify(log)}, JSON.stringify(actions));
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
        proc.unref = () => {}; proc.kill = () => {};
        if (args[1] === "install") {
          writeFileSync(join(options.env.ROOTPATH, "harper-config.yaml"), "rootPath: " + options.env.ROOTPATH + "\\n");
          queueMicrotask(() => proc.emit("exit", 0));
        } else if (args[1] === "run") {
          ownChild = realSpawn(process.execPath, ["--eval", ${selfMonitor ? "keepAliveChildScript(process.pid)" : JSON.stringify("setInterval(() => {}, 1000)")}], { detached: true, stdio: "ignore", env: options.env });
          writeFileSync(${JSON.stringify(pidFile)}, String(ownChild.pid));
          if (ownChild.pid) stopChildOnExit(ownChild.pid);
          running = true;
          return ownChild;
        }
        else throw new Error("unexpected spawn");
        return proc;
      } }));
      const tcp = await import(${JSON.stringify(TCP_PROBE)});
      mock.module(${JSON.stringify(TCP_PROBE)}, () => ({ ...tcp, localPortState: async () => running || ${occupied} ? "listening" : "free" }));
      const attribution = await import(${JSON.stringify(ATTRIBUTION)});
      const track = attribution.trackInitChild;
      mock.module(${JSON.stringify(ATTRIBUTION)}, () => ({ ...attribution,
        trackInitChild: child => track(child, { platform: "darwin" }),
      }));
      const init = await import(${JSON.stringify(INIT)});
      const bindCli = init.bindCli;
      mock.module(${JSON.stringify(INIT)}, () => ({ ...init, bindCli: fns => bindCli({ ...fns,
        harperBin: () => "fixture-harper.js",
        registerInitLaunchdService: async () => ({ kind: "managed", lines: [] }),
        repointMainServiceUnit: () => ({ kind: "unchanged" }),
        waitForHealth: async () => {
          if (!${occupied} && (!running || !existsSync(join(process.env.HOME, ".flair/data/harper-config.yaml")))) throw new Error("own install/start missing");
        },
      }) }));
      {
        const { foreignLoopbackIo, provableLoopbackIo } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "test/helpers/simulated-instance-guard.ts")).href)});
        const { resetCommandInstanceGuards } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist/lib/guarded-instance-fetch.js")).href)});
        const guard = ${JSON.stringify(options.guard ?? "matching")};
        let guardPid = 4242;
        const guardEnv = guard === "proxy" ? { HTTP_PROXY: "http://proxy.invalid" } : {};
        const baseIo = guard === "foreign" ? foreignLoopbackIo() : provableLoopbackIo();
        const io = { ...baseIo, run: (file, args) => guard === "foreign" ? baseIo.run(file, args) : baseIo.run(file, args).replace(/^p\\d+/m, "p" + guardPid) };
        resetCommandInstanceGuards({ io, env: guardEnv });
        globalThis.__guardSwitchIo = (change) => { if (change === "proxy") guardEnv.HTTP_PROXY = "http://proxy.invalid"; else guardPid++; };
      }
      const switchAfter = ${JSON.stringify(options.switchAfter ?? null)};
      let switchSeen = 0;
      const switchFile = ${JSON.stringify(join(home, "switch.at"))};
      const stored = new Map();
      globalThis.fetch = async (url, options = {}) => {
        const record = { path: new URL(String(url)).pathname, method: options.method ?? "GET", authorization: new Headers(options.headers).get("Authorization") };
        appendFileSync(${JSON.stringify(requests)}, JSON.stringify(record) + "\\n");
        if (switchAfter && (switchAfter.path === "/" ? record.path === "/" : record.path.startsWith(switchAfter.path)) &&
            (switchAfter.method === undefined || record.method === switchAfter.method) &&
            ++switchSeen === switchAfter.nth) {
          globalThis.__guardSwitchIo(switchAfter.change);
          const sent = readFileSync(${JSON.stringify(requests)}, "utf8").trim().split("\\n").filter((line) => ["Basic", "Bearer"].includes((JSON.parse(line).authorization ?? "").split(" ")[0])).length;
          writeFileSync(switchFile, String(sent));
        }
        if (!running && !${occupied}) throw new Error("released port");
        if (String(url).endsWith("/AgentAdminMutation")) {
          if (!${!!options.allowCreation}) return Response.json({ error: "authentication required" }, { status: 401 });
          const body = JSON.parse(options.body);
          if (body.op === "prepare") return Response.json({ ...body, mode: "bootstrap", protocol: 1, version: null });
          const now = new Date().toISOString();
          return Response.json({ op: body.op, effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
            stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
              admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, createdAt: now, updatedAt: now,
              originatorInstanceId: "instance-a" } });
        }
        if (options.method === "PATCH") return Response.json({});
        if (options.method === "GET" && new URL(String(url)).pathname.startsWith("/Agent/")) return Response.json({ id: decodeURIComponent(new URL(String(url)).pathname.split("/").pop()) });
        if (options.method === "PUT") stored.set(String(url), { id: decodeURIComponent(String(url).split("/").pop()), ...JSON.parse(options.body) });
        return new Response(JSON.stringify(stored.get(String(url)) ?? {}), { status: stored.has(String(url)) ? 200 : 404 });
      };
      const { program, setOccupiedListenerLookupForTests } = await import(${JSON.stringify(CLI)});
      setOccupiedListenerLookupForTests({ pids: () => { if (${occupied}) return [42]; return running ? [ownChild.pid] : []; }, rootPath: () => ({ rootPath: null, environReadable: false }) });
      ${watch ? `process.exit = code => { throw Object.assign(new Error("fixture exit"), { exitCode: code }); };` : ""}
      try {
      await program.parseAsync(${JSON.stringify(["init", "--port", "20991", "--ops-port", "20990", "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md", ...(skipStart ? ["--skip-start"] : []), ...(options.denyCreation ? ["--agent", "self-first"] : []), ...(options.agent ? ["--agent", "self-first"] : [])])}, { from: "user" });
      } catch (error) {
        if (typeof error.exitCode !== "number") throw error;
        process.exitCode = error.exitCode;
      }
      writeFileSync(${JSON.stringify(log)}, JSON.stringify(actions));
      ${watch
        ? `writeFileSync(${JSON.stringify(readyFile)}, "ready"); setInterval(() => {}, 1000);`
        : `ownChild?.kill("SIGKILL"); process.exit(0);`}
    `;
}

function listenerEnv(home: string): Record<string, string> {
  return { ...fixtureEnv(home), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-plain-listener process fixture arguments" };
}

for (const { skipStart, occupied } of [
  { skipStart: false, occupied: false },
  { skipStart: true, occupied: false },
  { skipStart: false, occupied: true },
]) {
  test(`fresh HOME from another cwd, occupied=${occupied}, skip-start=${skipStart}`, () => {
    const home = tempDir("ipl-");
    const log = join(home, "actions.json");
    const requests = join(home, "requests.jsonl");
    const env = listenerEnv(home);
    const script = listenerScript({ home, log, requests, skipStart, occupied, watch: false });
    const result = spawnSync("bun", ["--eval", script], { cwd: home, env, encoding: "utf8", timeout: 20_000 });
    expect(result.error).toBeUndefined();
    if (occupied) {
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("Refusing init");
      expect(result.stderr).toContain("port 20991");
      expect(result.stderr).toContain("pid 42");
      expect(result.stderr).toContain("Remedy:");
      expect(JSON.parse(readFileSync(log, "utf8")), result.stdout + result.stderr).toEqual([]);
      const sent = readFileSync(requests, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every(r => r.authorization === null)).toBe(true);
      return;
    }
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Flair initialized");
    expect(JSON.parse(readFileSync(log, "utf8")), result.stdout + result.stderr).toEqual(skipStart ? ["install"] : ["install", "run"]);
    const sent = readFileSync(requests, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(sent.some(r => r.authorization !== null)).toBe(!skipStart);
    if (!skipStart) {
      // No separate preflight without an agent: the seed's own checks are the only ones before its first write.
      const firstWrite = sent.findIndex(r => r.method === "PUT" && r.path.startsWith("/Memory/"));
      expect(firstWrite).toBeGreaterThan(0);
      expect(sent.slice(0, firstWrite).filter(r => r.method === "GET" && r.path.startsWith("/OrgSkillAssignment/"))).toHaveLength(1);
      // The audit read would be a POST to the operations root.
      expect(sent.filter(r => r.method === "POST" && r.path === "/")).toEqual([]);
    }
  }, 30_000);
}

for (const [name, opts, change] of [
  ["the skill preflight behind a listener that is not Harper", { guard: "foreign" as const }, "holder"],
  ["the skill preflight behind a proxy setting", { guard: "proxy" as const }, "proxy"],
  ["the skill seed without --agent behind a listener that is not Harper", { guard: "foreign" as const, agent: false }, "holder"],
  ["the skill seed without --agent behind a proxy setting", { guard: "proxy" as const, agent: false }, "proxy"],
  ["agent creation", { switchAfter: { path: "/OrgSkillAssignment/", method: "GET", nth: 1 } }, "holder"],
  ["the skill seed", { switchAfter: { path: "/", method: "POST", nth: 1 } }, "holder"],
  ["the skill seed", { switchAfter: { path: "/", method: "POST", nth: 1 } }, "proxy"],
  ["the audit read", { switchAfter: { path: "/Memory/", method: "PATCH", nth: 1 } }, "holder"],
  ["the audit read", { switchAfter: { path: "/Memory/", method: "PATCH", nth: 1 } }, "proxy"],
] as const) {
  test(`local init refuses ${name}${"switchAfter" in opts ? ` when the ${change} changes` : ""}`, () => {
    const home = tempDir("ipl-guard-");
    const requests = join(home, "requests.jsonl");
    const switchAfter = "switchAfter" in opts ? { ...opts.switchAfter, change } : undefined;
    const guard = "guard" in opts ? opts.guard : undefined;
    const script = listenerScript({ home, log: join(home, "actions.json"), requests,
      skipStart: false, occupied: false, watch: false, agent: !("agent" in opts), allowCreation: true, guard, switchAfter });
    const result = spawnSync("bun", ["--eval", script], { cwd: home, env: listenerEnv(home), encoding: "utf8", timeout: 30_000 });
    const out = result.stdout + result.stderr;
    expect(result.status, out).toBe(1);
    expect(out).not.toContain("Flair initialized");
    expect(out).toContain(change === "proxy" ? "HTTP_PROXY" : "unproven_local_instance");
    // A refused read ends the run there: it is not reported as an unverified audit log.
    if (name === "the audit read") expect(out).not.toContain("Audit log: UNVERIFIED");
    const sent = readFileSync(requests, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const authenticated = sent.filter((r) => ["Basic", "Bearer"].includes((r.authorization ?? "").split(" ")[0])).length;
    if (switchAfter) {
      const at = Number(readFileSync(join(home, "switch.at"), "utf8"));
      expect(authenticated).toBe(at);
    } else {
      expect(authenticated).toBe(0);
    }
  }, 60_000);
}

test("a prepare 401 after init starts Harper omits listener attribution", () => {
  const home = tempDir("ipl-");
  const script = listenerScript({ home, log: join(home, "actions.json"), requests: join(home, "requests.jsonl"),
    skipStart: false, occupied: false, watch: false, denyCreation: true });
  const result = spawnSync("bun", ["--eval", script], { cwd: home, env: listenerEnv(home), encoding: "utf8", timeout: 20_000 });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("HTTP 401");
  expect(result.stderr).not.toContain("Port 20991");
  expect(result.stderr).not.toContain("flair stop");
  expect(result.stderr).not.toMatch(/\bkill \d+/);
}, 30_000);

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, "utf8").trim()) return true;
    } catch {
      /* not written yet */
    }
    await Bun.sleep(25);
  }
  return false;
}

function pidFromFile(path: string): number {
  return Number(readFileSync(path, "utf8").trim());
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitForChildStopped(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (childRunning(pid) && Date.now() < deadline) await Bun.sleep(25);
  return !childRunning(pid);
}

test("the listener fixture's keep-alive child survives poll ticks and exits with its wrapper", async () => {
  const home = tempDir("ipl-");
  const log = join(home, "actions.json");
  const requests = join(home, "requests.jsonl");
  const pidFile = join(home, "keepalive-child.pid");
  const readyFile = join(home, "ready");
  const script = listenerScript({ home, log, requests, skipStart: false, occupied: false, watch: true });
  const wrapper: ChildProcess = spawn("bun", ["--eval", script], {
    cwd: home,
    env: listenerEnv(home),
    stdio: "ignore",
    timeout: EXIT_BUDGET_MS + 20_000,
  });
  expect(wrapper.pid).toBeGreaterThan(0);
  started.add(wrapper.pid as number);

  expect(await waitForFile(pidFile, 20_000), "fixture spawns its keep-alive child").toBe(true);
  const childPid = pidFromFile(pidFile);
  expect(childPid).toBeGreaterThan(0);
  started.add(childPid);
  expect(await waitForFile(readyFile, 20_000), "fixture reaches its hold").toBe(true);
  expect(alive(childPid)).toBe(true);

  await Bun.sleep(ALIVE_ACROSS_MS);
  expect(alive(wrapper.pid as number), "wrapper alive before the kill").toBe(true);
  expect(alive(childPid), "child alive across poll ticks while its wrapper lives").toBe(true);

  process.kill(wrapper.pid as number, "SIGKILL");

  const deadline = Date.now() + EXIT_BUDGET_MS;
  while (alive(childPid) && Date.now() < deadline) await Bun.sleep(50);
  expect(alive(childPid), "child exits after its wrapper is killed").toBe(false);
}, 60_000);

test("an early process.exit inside init stops the listener fixture's keep-alive child", async () => {
  const home = tempDir("ipl-");
  const log = join(home, "actions.json");
  const requests = join(home, "requests.jsonl");
  const pidFile = join(home, "keepalive-child.pid");
  // A plain child (no exit-with-parent watch) so the parent's handler is the
  // only thing that stops it on this path.
  const script = listenerScript({ home, log, requests, skipStart: false, occupied: false, watch: false, selfMonitor: false });
  const result = spawnSync("bun", ["--eval", script], { cwd: home, env: listenerEnv(home), encoding: "utf8", timeout: 20_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  // src/commands/init.ts ends this path with `process.exit(0)` at :2124, before
  // the fixture's own explicit stop line runs.
  const childPid = pidFromFile(pidFile);
  expect(childPid).toBeGreaterThan(0);
  started.add(childPid);
  expect(await waitForChildStopped(childPid, 5_000), "keep-alive child is stopped after init exits").toBe(true);
}, 30_000);

test("SIGTERM to the listener fixture stops its keep-alive child", async () => {
  const home = tempDir("ipl-");
  const log = join(home, "actions.json");
  const requests = join(home, "requests.jsonl");
  const pidFile = join(home, "keepalive-child.pid");
  const readyFile = join(home, "ready");
  // A plain child so the fixture's SIGTERM handler is the only thing that
  // stops it when the wrapper is signalled.
  const script = listenerScript({ home, log, requests, skipStart: false, occupied: false, watch: true, selfMonitor: false });
  const wrapper: ChildProcess = spawn("bun", ["--eval", script], {
    cwd: home,
    env: listenerEnv(home),
    stdio: "ignore",
    timeout: 40_000,
  });
  expect(wrapper.pid).toBeGreaterThan(0);
  started.add(wrapper.pid as number);

  expect(await waitForFile(pidFile, 20_000), "fixture spawns its keep-alive child").toBe(true);
  const childPid = pidFromFile(pidFile);
  expect(childPid).toBeGreaterThan(0);
  started.add(childPid);
  expect(await waitForFile(readyFile, 20_000), "fixture reaches its hold").toBe(true);
  expect(childRunning(childPid)).toBe(true);

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    wrapper.once("exit", (code, signal) => resolve({ code, signal })),
  );
  process.kill(wrapper.pid as number, "SIGTERM");
  const { code, signal } = await exited;
  expect(code).toBeNull();
  expect(signal).toBe("SIGTERM");
  expect(await waitForChildStopped(childPid, 5_000), "keep-alive child is stopped when the fixture gets SIGTERM").toBe(true);
}, 40_000);
