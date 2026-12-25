// managed-start-outcomes-2485.test.ts — flair#2485, driven through `flair start`.
//
// `flair start` on a launchd-managed instance prints a warning when the
// confirmation probe does not get a Flair health answer, naming what the probe
// saw (flair#2422). flair#2485 asks for command-level tests of that stderr for
// the foreign (incl. a redirect from the probed port), refused and unreachable
// outcomes, and for the probe to answer only for the port it probed.
//
// The darwin branch of `flair start` is exercised by overriding
// `process.platform` (the pattern test/unit-isolated/launchd-adopt-stop-deadline-2205.test.ts
// uses), with `launchctl`, `lsof` and `ps` answered by the mocked child_process
// module. Nothing here reaches the host's launchd and no Harper is spawned. The
// credentialed reachability wait goes to a loopback server this file starts and
// stops.
//
// The reachability wait and the probes all set `redirect: "manual"` (flair#3358)
// and stdout is forced non-TTY so the preAction version handshake makes no
// `/Health` request. The three stages run in order.
//   1. gatherDaemonEvidence's probe (simulated ECONNREFUSED)
//   2. waitForHealth's reachability wait (real fetch → fixture HTTP 200,
//      preceded by a simulated HTTP 503 in the redirect case)
//   3. recordManagedStartSidecar's confirmation probe (`outcome`)
// In the redirect case the confirmation probe is served by the real fetch
// against the local server, so that case exercises the real `probeHealth`/`fetch`
// redirect behaviour rather than a stub of it.
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tempDir } from "../helpers/temp-dir.ts";

const savedHome = process.env.HOME;
const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
let home = tempDir("flair2485-home-");
process.env.HOME = home;
Object.defineProperty(process, "platform", { value: "darwin" });
Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
/** The launchctl commands that change a job, in order, and the servers started directly (flair#3585 follow-up). */
const launchctlChanges: string[] = [];
const directSpawns: string[][] = [];
let jobLoaded = false;
let kickstartFails = false;
/** The health wait of the launchd attempt runs out: the clock moves past its deadline. */
let healthWaitRunsOut = false;
let clockOffset = 0;
mock.module("node:os", () => ({ ...require("node:os"), homedir: () => home }));
mock.module("node:child_process", () => ({
  ...childProcess,
  execSync: (cmd: string) => {
    if (cmd.startsWith("launchctl ")) {
      const verb = cmd.split(" ")[1];
      if (verb === "print") {
        if (jobLoaded) return "";
        throw Object.assign(new Error("Could not find service"), { status: 113 });
      }
      launchctlChanges.push(verb);
      if (verb === "bootstrap") jobLoaded = true;
      if (verb === "bootout") jobLoaded = false;
      if (verb === "kickstart" && kickstartFails) throw new Error("fixture kickstart failure");
      return "";
    }
    throw new Error(`unexpected execSync: ${cmd}`);
  },
  execFileSync: (cmd: string) => {
    if (cmd === "lsof") return "";
    if (cmd === "ps" || cmd === "/bin/ps") return "";
    throw new Error(`unexpected execFileSync: ${cmd}`);
  },
  spawn: (_cmd: string, args: string[]) => {
    directSpawns.push(args);
    return { pid: 4242, exitCode: null, signalCode: null, unref() {} };
  },
  spawnSync: (cmd: string, args: string[]) => {
    if (cmd === "plutil") return { status: 0, stdout: "OK", stderr: "" };
    if (cmd === "launchctl") {
      if (args[0] === "list") return { status: 113, stdout: "", stderr: "" };
      if (args[0] === "print") return { status: 0, stdout: "domain = {}", stderr: "" };
      if (args[0] === "print-disabled") return { status: 0, stdout: "disabled services = {}", stderr: "" };
    }
    throw new Error(`unexpected spawnSync: ${cmd} ${args}`);
  },
}));

type Outcome = "redirect" | "refused" | "unreachable";
let outcome: Outcome = "refused";
let noAuthProbes = 0;
let waitAttempts = 0;
const healthSequence: string[] = [];

const realFetch = globalThis.fetch;
const netError = (code: string) => Object.assign(new Error(code), { cause: { code } });
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (!url.endsWith("/Health")) return realFetch(input as string, init);
  noAuthProbes += 1;
  const stack = new Error().stack ?? "";
  if (stack.includes("gatherDaemonEvidence")) {
    healthSequence.push("daemon-evidence");
    return Promise.reject(netError("ECONNREFUSED"));
  }
  if (stack.includes("waitForHealth")) {
    waitAttempts += 1;
    if (directSpawns.length > 0) return new Response(FLAIR_HEALTH, { status: 200 });
    if (healthWaitRunsOut) {
      clockOffset += 120_000;
      return new Response("not ready", { status: 503 });
    }
    if (outcome === "redirect" && waitAttempts === 1) {
      healthSequence.push("reachability-wait:503");
      return new Response("not ready", { status: 503 });
    }
    healthSequence.push(outcome === "redirect" ? "reachability-wait:200" : "reachability-wait");
    return realFetch(input as string, init);
  }
  if (stack.includes("probeHealth") || stack.includes("recordManagedStartSidecar")) {
    healthSequence.push(`confirmation:${outcome}`);
    if (outcome === "redirect") return realFetch(input as string, init); // real fetch + real 302
    if (outcome === "refused") return Promise.reject(netError("ECONNREFUSED"));
    return Promise.reject(Object.assign(new Error("timeout"), { cause: { code: "ETIMEDOUT" } }));
  }
  throw new Error(`unexpected /Health caller:\n${stack}`);
}) as unknown as typeof fetch);

const { setHttpListenerOwnerReadForTests } = await import("../../src/lib/http-listener-owner.ts");
const { buildRepairPlist, launchdLabel, launchdPlistPath, program } = await import("../../src/cli.ts");

afterAll(() => {
  fetchSpy.mockRestore();
  Object.defineProperty(process, "platform", savedPlatform);
  if (savedIsTTY) Object.defineProperty(process.stdout, "isTTY", savedIsTTY);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
});

const FLAIR_HEALTH = JSON.stringify({ ok: true, version: "0.0.0-test", searchReady: true, buildCommit: null });

const servers: Server[] = [];
let port = 0;

async function listen(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

async function stopServers(): Promise<void> {
  for (const server of servers.splice(0)) {
    if (!server.listening) continue;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The probed port: Flair 200 to its first request (the reachability wait); the chosen answer after it. */
async function startProbed(mode: Outcome): Promise<void> {
  let targetPort = 0;
  if (mode === "redirect") {
    targetPort = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(FLAIR_HEALTH);
    });
  }
  let waitAnswered = false;
  port = await listen((_req, res) => {
    if (!waitAnswered) {
      waitAnswered = true;
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(FLAIR_HEALTH);
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/Health`, connection: "close" });
      res.end();
      return;
    }
    res.writeHead(500, { connection: "close" });
    res.end();
  });
}

function fixture(): string {
  home = tempDir("flair2485-");
  process.env.HOME = home;
  const dataDir = join(home, ".flair", "data");
  const agentsDir = join(home, "Library", "LaunchAgents");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  chmodSync(dataDir, 0o700);
  writeFileSync(join(home, ".flair", "admin-pass"), "fixture-pass\n", { mode: 0o600 });
  const config = { rootPath: dataDir, http: { port }, operationsApi: { network: { port: port - 1 } } };
  writeFileSync(join(dataDir, "harper-config.yaml"), JSON.stringify(config));
  writeFileSync(launchdPlistPath(launchdLabel(dataDir), agentsDir), buildRepairPlist(dataDir, config));
  return dataDir;
}

const exitCodes: unknown[] = [];

async function runStart(verb = "start"): Promise<string> {
  const errLines: string[] = [];
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errLines.push(args.map(String).join(" "));
    return undefined as unknown as void;
  });
  const logSpy = spyOn(console, "log").mockImplementation(() => undefined as unknown as void);
  const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCodes.push(code);
    throw new Error(`unexpected process.exit(${code})`);
  }) as unknown as typeof process.exit);
  try {
    await program.parseAsync(["node", "flair", verb, "--port", String(port)]);
  } catch (err) {
    if (exitCodes.length === 0) throw err;
  } finally {
    errSpy.mockRestore();
    logSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return errLines.join("\n");
}

beforeEach(() => {
  noAuthProbes = 0;
  healthSequence.length = 0;
  launchctlChanges.length = 0;
  directSpawns.length = 0;
  exitCodes.length = 0;
  jobLoaded = false;
  kickstartFails = false;
  healthWaitRunsOut = false;
  clockOffset = 0;
});

afterEach(async () => {
  await stopServers();
});

describe("flair#2485 — `flair start` names what the managed-start confirmation probe saw", () => {
  test("a redirect from the probed port is reported as a non-Flair answer, never as running", async () => {
    outcome = "redirect";
    waitAttempts = 0;
    await startProbed("redirect");
    fixture();
    const text = await runStart();
    expect(healthSequence).toEqual(["daemon-evidence", "reachability-wait:503", "reachability-wait:200", "confirmation:redirect"]);
    expect(text).toContain(`The initial reachability wait on port ${port} passed, but the confirmation probe got a response that was not a Flair health answer`);
    expect(text).toContain(`did not return Flair health (foreign)`);
    expect(text).not.toContain("Flair is running on port");
  });

  test("a refused connection is reported as refused", async () => {
    outcome = "refused";
    await startProbed("refused");
    fixture();
    const text = await runStart();
    expect(healthSequence).toEqual(["daemon-evidence", "reachability-wait", "confirmation:refused"]);
    expect(text).toContain(`The initial reachability wait on port ${port} passed, but the confirmation probe's connection was refused (nothing was listening)`);
    expect(text).toContain(`did not return Flair health (refused)`);
    expect(text).not.toContain("Flair is running on port");
  });

  test("an unreachable port is reported as unreachable", async () => {
    outcome = "unreachable";
    await startProbed("unreachable");
    fixture();
    const text = await runStart();
    expect(healthSequence).toEqual(["daemon-evidence", "reachability-wait", "confirmation:unreachable"]);
    expect(text).toContain(`The initial reachability wait on port ${port} passed, but the confirmation probe could not reach the port (timeout or network error)`);
    expect(text).toContain(`did not return Flair health (unreachable)`);
    expect(text).not.toContain("Flair is running on port");
  });
});

describe("a launchd start whose server answers is not undone by a later step (follow-up to flair#3587)", () => {
  const savedGroup = process.env.FLAIR_SOCKET_GROUP;
  afterEach(() => {
    if (savedGroup === undefined) delete process.env.FLAIR_SOCKET_GROUP;
    else process.env.FLAIR_SOCKET_GROUP = savedGroup;
    setHttpListenerOwnerReadForTests(null);
  });

  for (const [verb, message] of [
    ["start", "❌ Invalid FLAIR_SOCKET_GROUP 'no such group': "],
    ["restart", "❌ Flair failed to restart: Invalid FLAIR_SOCKET_GROUP 'no such group': "],
  ]) {
    test(`flair ${verb}: an invalid FLAIR_SOCKET_GROUP names itself, and the job stays loaded`, async () => {
      outcome = "refused";
      await startProbed("refused");
      fixture();
      process.env.FLAIR_SOCKET_GROUP = "no such group";
      const text = await runStart(verb);
      expect(text).toContain(message);
      expect(text).not.toMatch(/timeout|could not start the job/);
      expect(exitCodes[0]).toBe(1);
      expect(launchctlChanges.slice(-3)).toEqual(["bootout", "bootstrap", "kickstart"]);
      expect(jobLoaded).toBe(true);
      expect(directSpawns).toEqual([]);
    });

    for (const failure of ["kickstart", "health wait", "owner check"]) {
      test(`flair ${verb}: after a failed ${failure} the job is unloaded, and Flair starts directly`, async () => {
        outcome = "refused";
        await startProbed("refused");
        fixture();
        delete process.env.FLAIR_SOCKET_GROUP;
        kickstartFails = failure === "kickstart";
        healthWaitRunsOut = failure === "health wait";
        // Only the check of the launchd attempt fails; the one after the direct start has no listener table.
        if (failure === "owner check") setHttpListenerOwnerReadForTests(() => {
          if (directSpawns.length === 0) throw new Error("fixture owner check failure");
          return { kind: "unavailable", reason: "fixture", remedy: "fixture" };
        });
        const realNow = Date.now;
        const clock = spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
        const text = await runStart(verb).finally(() => clock.mockRestore());
        expect(text).toContain("launchd could not start the job");
        expect(launchctlChanges.slice(-3)).toEqual(["bootstrap", "kickstart", "bootout"]);
        expect(directSpawns).toHaveLength(1);
        expect(exitCodes).toEqual([]);
      });
    }
  }
});
