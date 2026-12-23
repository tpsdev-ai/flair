import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, readFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "./temp-dir.ts";
import nacl from "tweetnacl";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = pathToFileURL(join(ROOT, "dist/cli.js")).href;
const INIT = pathToFileURL(join(ROOT, "dist/commands/init.js")).href;
const SPAWN_ATTRIBUTION = pathToFileURL(join(ROOT, "dist/lib/init-spawn-attribution.js")).href;
const TCP_PROBE = pathToFileURL(join(ROOT, "dist/lib/init-tcp-probe.js")).href;
const OWNER = pathToFileURL(join(ROOT, "dist/lib/http-listener-owner.js")).href;
const PROCESS_START_TIME = pathToFileURL(join(ROOT, "dist/lib/process-start-time.js")).href;
const KEEP_ALIVE_CHILD = pathToFileURL(join(ROOT, "test/helpers/keepalive-with-parent.ts")).href;
const STOP_CHILD_ON_EXIT = pathToFileURL(join(ROOT, "test/helpers/stop-child-on-exit.ts")).href;
export const HTTP_PORT = 20991;
export const OPS_PORT = 20990;
const OWN_PID = 4242;

type ReuseScenario = "reuse-agent" | "reuse-other-key" | "reuse-other-id" | "reuse-503" | "reuse-split"
  | "reuse-loose-dir" | "reuse-dir-link" | "reuse-key-link" | "reuse-unsafe-prefix"
  | "reuse-parent-sync-error" | "reuse-sync-error" | "reuse-verify-403";
type Scenario = "sidecar-publish" | "sidecar-unknown-birth" | "sidecar-health-reject" | "sidecar-health-reject-exit" | "sidecar-health-reject-throw" | "own" | "own-sidecar" | "own-stopped" | "own-stopped-real-free" | "own-launchd" | "foreign-launchd" | "free" | "explicit-bind" | "missing-free" | "missing-listener" | "unknown" | "missing-error" | "missing-real-free" | "spawned" | "child-dead" | "other-child" | "post-unknown" | "root-mismatch" | "root-missing" | "install-race" | "owner-unknown" | "proc-mismatch" | "real-decoy" | "creation-pair" | ReuseScenario | "child-starting" | "lsof-child" | "lsof-empty" | "lsof-unknown" | "own-relisten";

export const EXISTING_SIDECAR = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;

interface Event {
  kind: "probe" | "fetch" | "auth" | "tcp" | "closed" | "child-alive" | "stopped" | "attribution" | "relisten" | "owner-dial" | "pidfile" | "child-exited" | "publish-attempt" | "publish-throw";
  host?: string;
  port?: number;
  url?: string;
  lookupIds?: string[];
  verification?: { signedBy?: string; wired: boolean };
  mutation?: { op: string; id: string; for?: string };
  method?: string;
}

function preparePlain(scenario: Scenario, probePort: number, authenticates: boolean, watch: boolean, options: { writePidFile?: boolean; realProcessExit?: boolean; selfMonitor?: boolean } = {}) {
  const creationPair = scenario === "creation-pair" || (scenario === "real-decoy" && probePort === OPS_PORT);
  const requested = scenario;
  const reuseAgent = scenario.startsWith("reuse-");
  const guardedPair = creationPair || reuseAgent;
  const reuseSeed = Buffer.alloc(32, 9);
  const storedSeed = requested === "reuse-other-key" ? Buffer.alloc(32, 8) : reuseSeed;
  const reusePublicKey = Buffer.from(nacl.sign.keyPair.fromSeed(storedSeed).publicKey).toString("base64url");
  const healthReject = requested === "sidecar-health-reject" || requested === "sidecar-health-reject-throw" || requested === "sidecar-health-reject-exit";
  const childExitsInHealthWait = requested === "sidecar-health-reject-exit";
  const publishThrows = requested === "sidecar-health-reject-throw";
  const ownSidecar = requested === "own-sidecar";
  // These scenarios reuse an existing structural scenario; `requested` keeps
  // their own seams below.
  if (healthReject) scenario = "sidecar-publish";
  if (ownSidecar || reuseAgent) scenario = "own";
  const writePidFile = watch || !!options.writePidFile;
  const realProcessExit = !!options.realProcessExit;
  const selfMonitor = options.selfMonitor ?? true;
  // "own-relisten" is "own" with --agent; after the health check's request the
  // HTTP port reports another PID.
  const relisten = scenario === "own-relisten";
  if (relisten) scenario = "own";
  const home = tempDir("ipa-");
  const unsafe = join(home, "unsafe");
  if (requested === "reuse-unsafe-prefix") {
    mkdirSync(unsafe);
    chmodSync(unsafe, 0o777);
  }
  if (reuseAgent) {
    const keys = join(home, ".flair", "keys");
    const dir = requested === "reuse-dir-link" ? keys + "-target" : keys;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (dir !== keys) symlinkSync(dir, keys);
    if (requested === "reuse-loose-dir") chmodSync(dir, 0o755);
    const key = join(dir, "canary.key");
    if (requested === "reuse-key-link") symlinkSync(key + "-target", key);
    writeFileSync(key, reuseSeed, { mode: 0o600 });
  }
  const adminPassPath = join(home, ".flair", "admin-pass");
  const originalAdminPass = Buffer.from([0x73, 0x61, 0x76, 0x65, 0x64, 0x0d, 0x0a, 0xff]);
  if (!authenticates) {
    mkdirSync(join(home, ".flair"));
    writeFileSync(adminPassPath, originalAdminPass, { mode: 0o600 });
  }
  const events = join(home, "events.jsonl");
  const actions = join(home, "actions.json");
  const keepAlivePidFile = join(home, "keepalive-child.pid");
  const keepAliveReadyFile = join(home, "ready");
  writeFileSync(events, "");
  writeFileSync(actions, JSON.stringify([]));
  if (["own", "own-stopped", "own-stopped-real-free", "own-launchd", "foreign-launchd"].includes(scenario)) {
    const dataDir = join(home, ".flair", "data");
    mkdirSync(dataDir, { recursive: true });
    // Pin the modes a PID-file proof requires: ownedInitPidfilePid rejects a
    // data dir or hdb.pid with group/other write bits, and default create modes
    // inherit the umask (0002 yields 0775/0664).
    chmodSync(dataDir, 0o700);
    writeFileSync(join(dataDir, "harper-config.yaml"), `rootPath: ${dataDir}\n`);
    writeFileSync(join(dataDir, "hdb.pid"), String(OWN_PID), { mode: 0o600 });
    if (ownSidecar) writeFileSync(join(dataDir, "flair-daemon.json"), EXISTING_SIDECAR);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, FLAIR_ADMIN_PASS: "plain-attribution-password" });
  if (scenario === "explicit-bind") env.FLAIR_HTTP_BIND = "192.0.2.10";
  const script = `
    import { mock } from "bun:test";
    import * as childProcess from "node:child_process";
    const realSpawn = childProcess.spawn;
    import { EventEmitter } from "node:events";
    import { appendFileSync, existsSync, fstatSync, fsyncSync, readFileSync, writeFileSync, mkdirSync, statSync, symlinkSync } from "node:fs";
    import { join } from "node:path";
    const events = ${JSON.stringify(events)};
    const actionsPath = ${JSON.stringify(actions)};
    const watch = ${watch};
    const log = event => appendFileSync(events, JSON.stringify(event) + "\\n");
    let running = false;
    let ownChild;
    let decoy;
    let childRootPath = "";
    let pidfileStaged = false;
    let publicationMock;
    const injectedPublicationErrors = new Set();
    const priorSidecar = ${JSON.stringify(`${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`)};
    const ownPid = ${ownSidecar ? "process.pid" : String(OWN_PID)};
    if (${ownSidecar ? "true" : "false"}) writeFileSync(join(${JSON.stringify(join(home, ".flair", "data"))}, "hdb.pid"), String(process.pid), { mode: 0o600 });
    const realFetch = globalThis.fetch;
    let installed = false;
    let stopped = false;
    let httpProbes = 0;
    let relistened = false;
    const procRoot = join(${JSON.stringify(home)}, "proc");
    const attribution = await import(${JSON.stringify(SPAWN_ATTRIBUTION)});
    const { keepAliveChildScript } = await import(${JSON.stringify(KEEP_ALIVE_CHILD)});
    const { stopChildOnExit } = await import(${JSON.stringify(STOP_CHILD_ON_EXIT)});
    const track = attribution.trackInitChild;
    mock.module(${JSON.stringify(SPAWN_ATTRIBUTION)}, () => ({ ...attribution,
      trackInitChild: child => track(child, { platform: ${JSON.stringify(scenario.startsWith("lsof-") ? "darwin" : "linux")}, procRoot }),
    }));
    const probe = await import(${JSON.stringify(TCP_PROBE)});
    const readPort = probe.localPortState;
    const { connect: awaitNetConnect } = await import("node:net");
    let startupProbes = 0;
    const connect = ({ host, port }) => {
      log({ kind: "tcp", port, host });
      if (running && ${scenario === "real-decoy"} && port === ${probePort}) {
        return (awaitNetConnect)({ host, port });
      }
      const socket = new EventEmitter();
      socket.setTimeout = () => {};
      socket.destroy = () => { log({ kind: "closed", port }); };
      queueMicrotask(() => {
        if (installed && !running && ${scenario === "install-race"}) socket.emit("connect");
        else if (running && ${scenario === "post-unknown"}) socket.emit("timeout");
        else if (running && ${scenario === "child-starting"} && startupProbes++ === 0) socket.emit("error", Object.assign(new Error("starting"), { code: "ECONNREFUSED" }));
        else if (running) socket.emit("connect");
        else if (${["own", "own-launchd", "foreign-launchd"].includes(scenario)} && (port === ${HTTP_PORT} || ${scenario === "own"})) socket.emit("connect");
        else if (${scenario.startsWith("own-stopped")} && ((port === ${HTTP_PORT} && httpProbes === 1) || port === ${OPS_PORT})) socket.emit("connect");
        else if (port === ${probePort} && ${scenario === "missing-listener"}) socket.emit("connect");
        else if (port === ${probePort} && ${scenario === "unknown"}) socket.emit("timeout");
        else socket.emit("error", Object.assign(new Error("fixture"), { code: ${JSON.stringify(scenario === "missing-error" ? "EACCES" : "ECONNREFUSED")} }));
      });
      return socket;
    };
    mock.module(${JSON.stringify(TCP_PROBE)}, () => ({ ...probe, localPortState: (port, host) => {
      if (port === ${HTTP_PORT} && ${scenario.startsWith("own-stopped")}) {
        stopped = ++httpProbes > 1;
        if (stopped) log({ kind: "stopped", port });
      }
      return (!running && ${scenario === "missing-real-free"}) || (stopped && ${scenario === "own-stopped-real-free"})
        ? readPort(port, host) : readPort(port, host, connect);
    } }));
    mock.module("node:child_process", () => ({ ...childProcess, spawn: (command, args, options) => {
      const actions = JSON.parse(readFileSync(actionsPath, "utf8"));
      actions.push(args[1]);
      writeFileSync(actionsPath, JSON.stringify(actions));
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      proc.unref = () => {}; proc.kill = () => {};
      if (args[1] === "install") {
        installed = true;
        writeFileSync(join(options.env.ROOTPATH, "harper-config.yaml"), "rootPath: " + options.env.ROOTPATH + "\\n");
        queueMicrotask(() => proc.emit("exit", 0));
      } else if (args[1] === "run") {
        childRootPath = options.env.ROOTPATH;
        ownChild = realSpawn(process.execPath, ["--eval", ${selfMonitor ? "keepAliveChildScript(process.pid)" : JSON.stringify("setInterval(() => {}, 1000)")}], { detached: true, stdio: "ignore", env: options.env });
        if (${writePidFile}) writeFileSync(${JSON.stringify(keepAlivePidFile)}, String(ownChild.pid));
        if (ownChild.pid) stopChildOnExit(ownChild.pid);
        running = true;
        mkdirSync(join(procRoot, "net"), { recursive: true });
        mkdirSync(join(procRoot, String(ownChild.pid), "fd"), { recursive: true });
        const rows = [${HTTP_PORT}, ${OPS_PORT}].map((port, i) =>
          "0: 0100007F:" + port.toString(16).toUpperCase() + " 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 " + (700 + i));
        writeFileSync(join(procRoot, "net", "tcp"), "header\\n" + rows.join("\\n") + "\\n");
        writeFileSync(join(procRoot, "net", "tcp6"), "header\\n");
        if (${scenario === "real-decoy"}) {
          decoy = Bun.serve({ hostname: "127.0.0.1", port: ${probePort}, fetch: req => {
            log({ kind: req.headers.has("Authorization") ? "auth" : "fetch", url: req.url });
            return new Response("{}", { status: 200 });
          } });
          const selected = rows.filter((_, i) => [${HTTP_PORT}, ${OPS_PORT}][i] !== ${probePort});
          writeFileSync(join(procRoot, "net", "tcp"), "header\\n" + selected.join("\\n") + "\\n");
        }
        if (${scenario !== "owner-unknown"}) for (let i = 0; i < 2; i++)
          symlinkSync("socket:[" + (${scenario === "proc-mismatch" ? 800 : 700} + i) + "]", join(procRoot, String(ownChild.pid), "fd", String(i)));
        if (${scenario === "child-dead"}) {
          ownChild.kill("SIGKILL");
          ownChild.emit("exit", 1);
          ownChild.exitCode = 1;
        }
        return ownChild;
      } else {
        throw new Error("unexpected spawn");
      }
      return proc;
    } }));
    if (${["root-mismatch", "root-missing"].includes(scenario)}) mock.module(${JSON.stringify(pathToFileURL(join(ROOT, "dist/lib/init-listener-environ.js")).href)}, () => ({ readInitListenerRootPath: () => ({ environReadable: true, rootPath: ${scenario === "root-missing" ? "null" : '"/other/data"'} }) }));
    if (${scenario === "sidecar-unknown-birth"}) {
      const startTime = await import(${JSON.stringify(PROCESS_START_TIME)});
      mock.module(${JSON.stringify(PROCESS_START_TIME)}, () => ({ ...startTime, readProcessStartTimeMs: () => null }));
    }
    if (${requested === "reuse-sync-error" || requested === "reuse-parent-sync-error" || requested === "reuse-loose-dir"}) {
      const keys = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist/lib/agent-key-file.js")).href)});
      const target = statSync(${JSON.stringify(join(home, ".flair", requested === "reuse-parent-sync-error" ? "" : "keys"))});
      keys.setAgentKeyFileTestHooks(${requested !== "reuse-loose-dir"} ? {
        syncKeysDir: fd => {
          const dir = fstatSync(fd);
          if (dir.dev === target.dev && dir.ino === target.ino) throw new Error("fixture reuse sync failed");
          fsyncSync(fd);
        },
      } : {
        beforeKeyRead: () => {
          if ((statSync(join(process.env.HOME, ".flair", "keys")).mode & 0o777) !== 0o700) throw new Error("unexpected directory mode before read");
        },
      });
    }
    const init = await import(${JSON.stringify(INIT)});
    const bindCli = init.bindCli;
    mock.module(${JSON.stringify(INIT)}, () => ({ ...init, bindCli: fns => bindCli({ ...fns,
      harperBin: () => "fixture-harper.js",
      registerInitLaunchdService: async () => ({ kind: "managed", lines: [] }),
      repointMainServiceUnit: () => ({ kind: "unchanged" }),
      proveAdminPassAgainstInstance: async () => ${authenticates ? "null" : JSON.stringify("injected credential rejection")},
      ${healthReject ? `waitForHealth: async () => {
        writeFileSync(join(childRootPath, "hdb.pid"), String(ownChild.pid), { mode: 0o600 });
        ${childExitsInHealthWait ? `await new Promise(resolve => {
          ownChild.once("exit", () => resolve());
          ownChild.kill("SIGKILL");
        });
        log({ kind: "child-exited" });` : ""}
        throw new Error("fixture health rejection");
      },` : ""}
      ${childExitsInHealthWait ? `writeDaemonSidecar: (...args) => {
        log({ kind: "publish-attempt" });
        return fns.writeDaemonSidecar(...args);
      },` : ""}
      ${publishThrows ? `writeDaemonSidecar: (publicationMock = (() => {
        let calls = 0;
        return mock((...args) => {
          calls += 1;
          if (calls >= 2) {
            try {
              throw new Error("fixture publication failure");
            } catch (injected) {
              injectedPublicationErrors.add(injected);
              throw injected;
            }
          }
          return fns.writeDaemonSidecar(...args);
        });
      })()),` : ""}
      resolveInstanceServingPid: ${["own", "own-stopped", "own-stopped-real-free", "own-launchd", "foreign-launchd"].includes(scenario) ? `() => { log({ kind: "attribution" }); return ownPid; }` : "fns.resolveInstanceServingPid"},
      verifyHttpListenerOwnershipAfterStart: (port, dataDir, ownPid, opts) => {
        log({ kind: "owner-dial", port, host: opts?.dial ? opts.dial.address : "none" });
        return fns.verifyHttpListenerOwnershipAfterStart(port, dataDir, ownPid, opts);
      },
    }) }));
    const stored = new Map();
    globalThis.fetch = async (url, options = {}) => {
      if (running && ${["sidecar-publish", "sidecar-unknown-birth"].includes(scenario)} && !pidfileStaged && /\\/health$/i.test(String(url))) {
        pidfileStaged = true;
        if (${scenario === "sidecar-unknown-birth"}) writeFileSync(join(childRootPath, "flair-daemon.json"), priorSidecar);
        writeFileSync(join(childRootPath, "hdb.pid"), String(ownChild.pid), { mode: 0o600 });
        log({ kind: "pidfile" });
      }
      if (running && ${scenario === "real-decoy"} && String(url).includes(":" + ${probePort} + "/")) return realFetch(url, options);
      const authorization = new Headers(options.headers).get("Authorization");
      const authorized = authorization !== null;
      let verification;
      if (${reuseAgent} && options.method === "GET" && String(url).endsWith("/Agent/canary")) {
        const { parseTpsEd25519Header, importEd25519Key } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "resources/ed25519-auth.ts")).href)});
        const auth = parseTpsEd25519Header(authorization);
        const payload = auth && [auth.agentId, auth.tsRaw, auth.nonce, "GET", "/Agent/canary"].join(":");
        const valid = auth && await crypto.subtle.verify("Ed25519", await importEd25519Key(${JSON.stringify(reusePublicKey)}),
          Buffer.from(auth.signatureB64, "base64"), Buffer.from(payload));
        verification = { signedBy: valid ? auth.agentId : undefined, wired: existsSync(join(process.env.HOME, ".claude.json")) };
      }
      const command = ${guardedPair} && options.method === "POST" ? (() => { try { return JSON.parse(options.body); } catch { return undefined; } })() : undefined;
      const lookup = command?.operation === "search_by_id" && command.table === "Agent";
      const mutation = String(url).endsWith("/AgentAdminMutation");
      log({ kind: authorized ? "auth" : "fetch", url: String(url), method: options.method, verification,
        lookupIds: lookup ? command.ids : undefined, mutation: mutation ? command : undefined });
      if (${guardedPair} && mutation) return Response.json({ error: "bootstrap_roster_not_empty" }, { status: 409 });
      if (${reuseAgent}) {
        if (lookup) {
          if (${requested === "reuse-503"}) return new Response("busy", { status: 503 });
          return Response.json([{ id: ${JSON.stringify(requested === "reuse-other-id" ? "other" : "canary")}, kind: "agent", publicKey: ${JSON.stringify(reusePublicKey)} }]);
        }
        if (verification && ${requested === "reuse-verify-403"}) return new Response("forbidden", { status: 403 });
        if (options.method === "GET" && String(url).includes("/Agent/")) return Response.json({ id: "canary" });
      }
      if (${relisten} && !relistened && /:${HTTP_PORT}\\/Health$/.test(String(url))) {
        relistened = true;
        log({ kind: "relisten", port: ${HTTP_PORT} });
      }
      if ((!running && ${!["own", "own-stopped", "own-stopped-real-free", "own-launchd", "foreign-launchd"].includes(scenario)}) || (${["own-launchd", "foreign-launchd"].includes(scenario)} && String(url).includes(":" + ${OPS_PORT} + "/"))) throw new Error("released port");
      if (options.method === "PUT") stored.set(String(url), { id: decodeURIComponent(String(url).split("/").pop()), ...JSON.parse(options.body) });
      return new Response(JSON.stringify(stored.get(String(url)) ?? {}), { status: stored.has(String(url)) || /\\/health$/i.test(String(url)) ? 200 : 404 });
    };
    const { program, setOccupiedListenerLookupForTests } = await import(${JSON.stringify(CLI)});
    {
      const { provableLoopbackIo } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "test/helpers/simulated-instance-guard.ts")).href)});
      const { resetCommandInstanceGuards } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist/lib/guarded-instance-fetch.js")).href)});
      const io = provableLoopbackIo();
      if (${guardedPair}) {
        const run = io.run;
        io.run = (file, args) => {
          if (!file.endsWith("/lsof")) return run(file, args);
          const httpPid = ownChild?.pid ?? ownPid;
          const opsPid = decoy ? process.pid : ${requested === "reuse-split"} ? httpPid + 1 : httpPid;
          return ["p" + httpPid, "f10", "tIPv4", "n127.0.0.1:${HTTP_PORT}",
            "p" + opsPid, "f11", "tIPv4", "n127.0.0.1:${OPS_PORT}", ""].join("\\n");
        };
      }
      resetCommandInstanceGuards({ io, env: {} });
    }
    if (${scenario === "explicit-bind"}) {
      const owner = await import(${JSON.stringify(OWNER)});
      owner.setHttpListenerOwnerReadForTests(() => ({ kind: "sockets", sockets: [{ port: ${HTTP_PORT}, pid: ownChild.pid, address: "127.0.0.1", family: 4 }] }));
      owner.setHttpListenerOwnerConnectForTests(async () => "refused");
    }
    setOccupiedListenerLookupForTests({
      pids: (port) => { log({ kind: "probe", port }); if (relistened && port === ${HTTP_PORT}) return [${OWN_PID + 1}]; return running && ${scenario === "lsof-child"} ? [ownChild.pid] : running && ${scenario === "lsof-empty"} ? [] : running && ${scenario === "other-child"} ? [ownChild.pid + 1] : ${["own", "own-stopped", "own-stopped-real-free"].includes(scenario) ? `stopped ? [] : [ownPid]` : ["own-launchd", "foreign-launchd"].includes(scenario) ? `port === ${HTTP_PORT} ? [${scenario === "own-launchd" ? OWN_PID : OWN_PID + 1}] : []` : scenario === "free" || scenario === "explicit-bind" ? "[]" : "null"}; },
      rootPath: () => ({ rootPath: null, environReadable: false }),
    });
    const realExit = process.exit;
    ${realProcessExit ? "" : `process.exit = code => { throw Object.assign(new Error("fixture exit"), { exitCode: code }); };`}
    try {
    await program.parseAsync(${JSON.stringify([
      "init", ...(scenario === "real-decoy" || creationPair || relisten || reuseAgent ? ["--agent", "canary"] : []), ...(scenario === "explicit-bind" ? ["--http-bind", "0.0.0.0"] : []), "--port", String(HTTP_PORT), "--ops-port", String(OPS_PORT),
      ...(requested === "reuse-unsafe-prefix" ? ["--keys-dir", `${unsafe}/../.flair/keys`] : []),
      ...(reuseAgent ? ["--client", "claude-code"] : ["--no-mcp"]), "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md",
    ])}, { from: "user" });
    } catch (error) {
      if (typeof error.exitCode !== "number") throw error;
      process.exitCode = error.exitCode;
    } finally {
      for (const result of publicationMock?.mock.results ?? []) {
        if (result.type === "throw" && injectedPublicationErrors.has(result.value)) log({ kind: "publish-throw" });
      }
      if (watch) {
        writeFileSync(${JSON.stringify(keepAliveReadyFile)}, "ready");
        setInterval(() => {}, 1000);
      } else {
        if (${scenario === "real-decoy"} && decoy) {
          process.kill(ownChild.pid, 0);
          log({ kind: "child-alive" });
        }
        ownChild?.kill("SIGKILL");
        decoy?.stop(true);
      }
    }
    if (!watch) {
      writeFileSync(actionsPath, JSON.stringify(JSON.parse(readFileSync(actionsPath, "utf8"))));
      realExit(process.exitCode ?? 0);
    }
  `;
  return { home, env, script, events, actions, adminPassPath, originalAdminPass, keepAlivePidFile, keepAliveReadyFile };
}

export function runPlain(scenario: Scenario, probePort = HTTP_PORT, authenticates = true) {
  const { home, env, script, events, actions, adminPassPath, originalAdminPass } = preparePlain(scenario, probePort, authenticates, false);
  const result = spawnSync("bun", ["--eval", script], { cwd: home, env: { ...(env), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-plain-attribution-fixture process fixture arguments" }, encoding: "utf8", timeout: 25_000 });
  const eventList: Event[] = readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { result, home, adminPassPath, originalAdminPass, events: eventList, actions: JSON.parse(readFileSync(actions, "utf8")) as string[] };
}

/**
 * Drive a scenario through a real `process.exit` inside init instead of the
 * throwing stub, so the wrapper exits before its `finally` runs. The child is a
 * plain keep-alive, so the parent's exit handler is the only stop; its pid is
 * written so the caller can assert it was stopped.
 */
export function runPlainEarlyExit(scenario: Scenario, probePort = HTTP_PORT, authenticates = true) {
  const { home, env, script, events, keepAlivePidFile } = preparePlain(scenario, probePort, authenticates, false, { writePidFile: true, realProcessExit: true, selfMonitor: false });
  const result = spawnSync("bun", ["--eval", script], { cwd: home, env: { ...(env), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-plain-attribution-fixture process fixture arguments" }, encoding: "utf8", timeout: 25_000 });
  const childPid = Number(readFileSync(keepAlivePidFile, "utf8").trim());
  const eventList: Event[] = readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { result, home, childPid, events: eventList };
}

/**
 * The same fixture wrapper, left running after init so a caller can observe the
 * keep-alive child and then kill the wrapper (flair#3247).
 */
export function runPlainWatch(scenario: Scenario, probePort = HTTP_PORT, authenticates = true) {
  const { home, env, script, events, keepAlivePidFile, keepAliveReadyFile } = preparePlain(scenario, probePort, authenticates, true);
  const proc: ChildProcess = spawn("bun", ["--eval", script], { cwd: home, env: { ...(env), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-plain-attribution-fixture process fixture arguments" }, stdio: "ignore", timeout: 25_000 });
  return { proc, home, eventsPath: events, keepAlivePidFile, keepAliveReadyFile };
}
