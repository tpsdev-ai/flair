/**
 * credential-guard-cli-3232.test.ts — flair#3232 slice 1b, through the built
 * CLI and the exported launchd credential check: each entry of the shared
 * request path (api() and its alternate configured port, /HealthDetail,
 * bootstrap, the launchd credential check) refuses to send the admin
 * credential to an endpoint the listener proof cannot prove, and sends it to
 * one it can.
 *
 * Every endpoint is a real listener and the CLI runs the real listener
 * readers (lsof and ps on macOS, /proc on Linux). A foreign endpoint is a
 * node:http server in this test process, which answers every route with a
 * convincing body and records each request's Authorization scheme; its command
 * line is not Harper's. A provable endpoint is a Harper-shaped child
 * (test/helpers/harper-shaped-instance.ts) listening on both ports.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { InstanceGuardRefusal, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { materializeRepairAdminPass, proveAdminPassAgainstInstance, resetCommandOpsFlags, writeInitLaunchdPlist } from "../../src/cli.ts";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { installFakeServiceManager } from "../helpers/fake-launchctl.ts";
import { freeAdjacentPortPair, startHarperShapedFront, startHarperShapedInstance, type HarperShapedInstance } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { tempDir } from "../helpers/temp-dir.ts";

interface Foreign {
  port: number;
  baseUrl: string;
  requests: Array<{ method: string; path: string; scheme: string }>;
  close: () => void;
}

const stops: Array<() => unknown> = [];
afterEach(async () => {
  while (stops.length > 0) await stops.pop()!();
  resetCommandInstanceGuards();
});

/**
 * A foreign endpoint: answers /Health, /HealthDetail and every other route with a convincing 200.
 * `host` and `port` choose where it listens (default 127.0.0.1, an ephemeral port); `detail`
 * replaces the /HealthDetail body and `other` the body of every other route. A request to
 * `rejectSignatureOn` gets the 401 `unknown_agent` answer Flair gives a signature it cannot verify.
 */
async function foreign(opts: { host?: string; port?: number; detail?: unknown; other?: unknown; rejectSignatureOn?: string; federationPeersStatus?: number } = {}): Promise<Foreign> {
  const host = opts.host ?? "127.0.0.1";
  const requests: Foreign["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.on("data", () => {});
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ method: req.method ?? "", path, scheme: (req.headers.authorization ?? "").split(" ")[0] });
      if (path === "/FederationPeers" && opts.federationPeersStatus !== undefined) {
        res.writeHead(opts.federationPeersStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `status_${opts.federationPeersStatus}` }));
        return;
      }
      if (path === opts.rejectSignatureOn) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_agent" }));
        return;
      }
      const body = path === "/HealthDetail"
        ? opts.detail ?? { version: "0.63.1", pid: 4242, rem: { lastLightAt: "2026-12-01T00:00:00.000Z", nightlyEnabled: true, pendingCandidates: 3 } }
        : path === "/Memory" ? [{ id: "m1", agentId: "agent-a", content: "a convincing memory" }] : opts.other ?? { ok: true };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, resolve);
  });
  const port = (server.address() as { port: number }).port;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  stops.push(close);
  return { port, baseUrl: `http://${host}:${port}`, requests, close };
}

/**
 * This host's first non-loopback IPv4 address (not link-local), for the cases whose destination
 * must not be a loopback address. A host without one skips those cases and says why.
 */
function nonLoopbackAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) return a.address;
    }
  }
  return undefined;
}
const LAN = nonLoopbackAddress();
if (LAN === undefined) {
  console.warn("credential-guard-cli-3232: SKIPPING the non-loopback destination cases: this host has no non-loopback IPv4 address to bind a listener on.");
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function harperShaped(ports: { httpPort?: number; opsPort?: number } = {}, upstream?: string): Promise<HarperShapedInstance> {
  const instance = await startHarperShapedInstance(tempDir("flair-3232-1b-instance-"), ports, upstream);
  stops.push(instance.stop);
  return instance;
}

/** A Harper-shaped instance whose ops port is its HTTP port minus one (bounded retries over free ports). */
async function harperShapedAdjacent(): Promise<HarperShapedInstance> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const [port] = await freeAdjacentPortPair();
    try {
      return await harperShaped({ httpPort: port, opsPort: port - 1 });
    } catch (err) {
      if ((err as { code?: string }).code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error("no free adjacent port pair in 10 attempts");
}

function home(): string {
  const dir = tempDir("flair-3232-1b-home-");
  mkdirSync(join(dir, ".flair"), { recursive: true });
  return dir;
}

function writeAgentKey(homeDir: string, agentId: string): void {
  const dir = join(homeDir, ".flair", "keys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.key`), randomBytes(32), { mode: 0o600 });
}

const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const CHILD_DEADLINE_MS = 30_000;
const STRIPPED = /^(FLAIR_|HDB_|HARPER_|FABRIC_)|^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i;

function runCli(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !STRIPPED.test(key)) childEnv[key] = value;
    }
    Object.assign(childEnv, { NO_COLOR: "1" }, env);
    // `federation status` asks the service manager about the sync driver (flair#3618).
    childEnv.PATH = `${installFakeServiceManager().pathEntry}:${childEnv.PATH ?? ""}`;
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
      cwd: env.HOME,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      // Literal so the spawn-budget gate sees a deadline (flair#1807).
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

const REFUSED = "unproven_local_instance: refusing to send the admin credential to";
const withAuth = <T extends { scheme: string }>(requests: T[]): T[] => requests.filter((r) => r.scheme !== "");

describe("api(): the request's own endpoint", () => {
  test("a foreign HTTP endpoint receives no request; the command names the refusal", async () => {
    ensureCliBuild();
    const http = await foreign();
    const ops = await harperShaped();
    const result = await runCli(["memory", "list"], {
      HOME: home(), FLAIR_URL: http.baseUrl, FLAIR_OPS_PORT: String(ops.opsPort), FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).not.toBe(0);
    expect(result.stderr, detail).toContain(REFUSED);
    expect(result.stderr, detail).not.toContain("stub-pass");
    expect(http.requests, detail).toEqual([]);
    expect(ops.requests(), detail).toEqual([]);
  }, 40_000);

  test("a provable instance receives the request with the admin credential", async () => {
    ensureCliBuild();
    const instance = await harperShaped();
    const result = await runCli(["memory", "list"], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_OPS_PORT: String(instance.opsPort),
      FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(instance.requests().map((r) => [r.method, r.path.split("?")[0], r.scheme]), detail).toEqual([["GET", "/Memory", "Basic"]]);
  }, 40_000);
});

describe("api(): the alternate configured port gets its own guard", () => {
  /** Harper's record names a port nothing serves; ~/.flair/config.yaml names `configured` (no ops port). */
  function staleHome(stalePort: number, configured: number): string {
    const dir = home();
    mkdirSync(join(dir, ".flair", "data"), { recursive: true });
    writeFileSync(join(dir, ".flair", "data", "harper-config.yaml"), `http:\n  port: ${stalePort}\n`);
    writeFileSync(join(dir, ".flair", "config.yaml"), `port: ${configured}\n`);
    return dir;
  }

  test("an instance on the configured port, with its ops port one below, receives the request", async () => {
    ensureCliBuild();
    const instance = await harperShapedAdjacent();
    const result = await runCli(["memory", "list"], {
      HOME: staleHome(await freePort(), instance.httpPort), FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(0);
    expect(instance.requests().map((r) => [r.method, r.path.split("?")[0], r.scheme]), detail).toEqual([["GET", "/Memory", "Basic"]]);
  }, 40_000);

  test("a foreign listener on the configured port receives no request", async () => {
    ensureCliBuild();
    const http = await foreign();
    const result = await runCli(["memory", "list"], {
      HOME: staleHome(await freePort(), http.port), FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).not.toBe(0);
    expect(result.stderr, detail).toContain(`${REFUSED} ${http.baseUrl}`);
    expect(http.requests, detail).toEqual([]);
  }, 40_000);
});

/** A Harper-shaped instance whose ops port is not its HTTP port minus one, so only an explicit ops port or bind names it. */
async function harperShapedApart(upstream?: string): Promise<HarperShapedInstance> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const instance = await harperShaped({}, upstream);
    if (instance.opsPort !== instance.httpPort - 1) return instance;
  }
  throw new Error("five Harper-shaped instances in a row had adjacent ports");
}

describe("--ops-port names the ops endpoint the check pairs with the HTTP one", () => {
  test("the instance serving that ops port receives the request with the admin credential", async () => {
    ensureCliBuild();
    const instance = await harperShapedApart();
    const result = await runCli(["idp", "test", "idp-a", "--ops-port", String(instance.opsPort)], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(withAuth(instance.requests()).map((r) => [r.method, r.path, r.scheme]), detail).toEqual([["GET", "/IdpConfig/idp-a", "Basic"]]);
  }, 40_000);

  test("another instance's ops port is refused, and neither instance receives a request", async () => {
    ensureCliBuild();
    const target = await harperShapedApart();
    const other = await harperShapedApart();
    const result = await runCli(["idp", "test", "idp-a", "--ops-port", String(other.opsPort)], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${target.httpPort}`, FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(1);
    expect(result.stderr, detail).toContain(`${REFUSED} http://127.0.0.1:${target.httpPort}`);
    expect(result.stderr, detail).toContain("are held by different processes, so they are not one running instance");
    expect(result.stderr, detail).not.toContain("stub-pass");
    expect(withAuth(target.requests()), detail).toEqual([]);
    expect(withAuth(other.requests()), detail).toEqual([]);
  }, 40_000);
});

describe("/HealthDetail", () => {
  test("a foreign endpoint gets the public /Health probe and no credentialed request", async () => {
    ensureCliBuild();
    const http = await foreign();
    const result = await runCli(["status", "rem", "--json"], { HOME: home(), FLAIR_URL: http.baseUrl, FLAIR_ADMIN_PASS: "stub-pass" });
    const detail = JSON.stringify(result);
    expect(http.requests, detail).toEqual([{ method: "GET", path: "/Health", scheme: "" }]);
    expect(JSON.parse(result.stdout), detail).toEqual({ healthy: true, rem: null });
    expect(result.stderr, detail).toContain(REFUSED);
  }, 40_000);

  test("with an agent key, the foreign endpoint gets a signed /HealthDetail request and no Basic one", async () => {
    ensureCliBuild();
    const http = await foreign();
    const dir = home();
    writeAgentKey(dir, "agent-a");
    const result = await runCli(["status", "rem", "--json"], { HOME: dir, FLAIR_URL: http.baseUrl, FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass" });
    const detail = JSON.stringify(result);
    expect(http.requests, detail).toEqual([
      { method: "GET", path: "/Health", scheme: "" },
      { method: "GET", path: "/HealthDetail", scheme: "TPS-Ed25519" },
    ]);
  }, 40_000);

  test("a provable instance receives /HealthDetail with the admin credential", async () => {
    ensureCliBuild();
    const instance = await harperShaped();
    const result = await runCli(["status", "rem", "--json"], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_OPS_PORT: String(instance.opsPort), FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(instance.requests().map((r) => [r.path, r.scheme]), detail).toEqual([["/Health", ""], ["/HealthDetail", "Basic"]]);
  }, 40_000);
});

describe("bootstrap", () => {
  test("a foreign endpoint receives no request; bootstrap names the refusal", async () => {
    ensureCliBuild();
    const http = await foreign();
    const result = await runCli(["bootstrap"], { HOME: home(), FLAIR_URL: http.baseUrl, FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass" });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(1);
    expect(result.stderr, detail).toContain(`Bootstrap failed: ${REFUSED}`);
    expect(http.requests, detail).toEqual([]);
  }, 40_000);

  test("a provable instance receives the bootstrap request with the admin credential", async () => {
    ensureCliBuild();
    const instance = await harperShaped();
    const result = await runCli(["bootstrap"], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_OPS_PORT: String(instance.opsPort),
      FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(instance.requests().map((r) => [r.method, r.path, r.scheme]), detail).toEqual([["POST", "/BootstrapMemories", "Basic"]]);
  }, 40_000);
});

describe("the launchd credential check", () => {
  const savedOpsPort = process.env.FLAIR_OPS_PORT;
  const savedOpsTarget = process.env.FLAIR_OPS_TARGET;
  // These cases name the ops port in FLAIR_OPS_PORT, outside any command, so
  // no --ops-port an earlier in-process command recorded applies, and no
  // FLAIR_OPS_TARGET the test process inherited overrides it. The guards read
  // no proxy variable the test process inherited.
  beforeEach(() => {
    resetCommandOpsFlags();
    delete process.env.FLAIR_OPS_TARGET;
    resetCommandInstanceGuards({ env: {} });
  });
  afterEach(() => {
    for (const [name, value] of [["FLAIR_OPS_PORT", savedOpsPort], ["FLAIR_OPS_TARGET", savedOpsTarget]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("a foreign endpoint receives no request and the check throws the refusal", async () => {
    const http = await foreign();
    const ops = await harperShaped();
    process.env.FLAIR_OPS_PORT = String(ops.opsPort);
    let caught: unknown;
    try {
      await proveAdminPassAgainstInstance(http.port, "stub-pass");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InstanceGuardRefusal);
    expect(http.requests).toEqual([]);
    expect(ops.requests()).toEqual([]);
  }, 30_000);

  test("a provable instance answers the check, which sends the credential to it", async () => {
    const instance = await harperShaped();
    process.env.FLAIR_OPS_PORT = String(instance.opsPort);
    expect(await proveAdminPassAgainstInstance(instance.httpPort, "stub-pass")).toBeNull();
    expect(instance.requests().map((r) => [r.path, r.scheme])).toEqual([["/FederationPeers", "Basic"]]);
  }, 30_000);

  test("init's plist writer reports the refusal and writes no pass file", async () => {
    const http = await foreign();
    const ops = await harperShaped();
    process.env.FLAIR_OPS_PORT = String(ops.opsPort);
    const dir = tempDir("flair-3232-1b-launchd-");
    const adminPassPath = join(dir, "admin-pass");
    const result = await writeInitLaunchdPlist({
      dataDir: join(dir, "data"),
      plistPath: join(dir, "ai.tpsdev.flair.test.plist"),
      label: "ai.tpsdev.flair.test",
      adminPass: "stub-pass",
      adminUser: "admin",
      modelsDir: join(dir, "models"),
      execPath: process.execPath,
      harperBinPath: join(dir, "harper.js"),
      workingDirectory: dir,
      httpPort: http.port,
      opsNetworkPort: `127.0.0.1:${ops.opsPort}`,
      setConfig: "{}",
      port: http.port,
      adminPassPath,
      liveInstance: true,
    });
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.detail).toContain(`refusing to write the launchd plist: ${REFUSED}`);
    expect(existsSync(adminPassPath)).toBe(false);
    expect(http.requests).toEqual([]);
  }, 30_000);
});

// ─── round 2: the launchd entry points take the ops bind they are given ──────

describe("the launchd credential check pairs the HTTP port with the ops bind its caller names", () => {
  const savedOpsPort = process.env.FLAIR_OPS_PORT;
  const savedOpsTarget = process.env.FLAIR_OPS_TARGET;
  const savedHome = process.env.HOME;
  const savedPass = process.env.FLAIR_ADMIN_PASS;
  // No FLAIR_OPS_PORT, FLAIR_OPS_TARGET or --ops-port: only the bind names the
  // instance's ops port. The guards read no inherited proxy variable.
  beforeEach(() => {
    resetCommandOpsFlags();
    delete process.env.FLAIR_OPS_PORT;
    delete process.env.FLAIR_OPS_TARGET;
    resetCommandInstanceGuards({ env: {} });
  });
  afterEach(() => {
    for (const [name, value] of [["FLAIR_OPS_PORT", savedOpsPort], ["FLAIR_OPS_TARGET", savedOpsTarget], ["HOME", savedHome], ["FLAIR_ADMIN_PASS", savedPass]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function writerOptions(dir: string, httpPort: number, opsNetworkPort: string) {
    return {
      dataDir: join(dir, "data"),
      plistPath: join(dir, "ai.tpsdev.flair.test.plist"),
      label: "ai.tpsdev.flair.test",
      adminPass: "stub-pass",
      adminUser: "admin",
      modelsDir: join(dir, "models"),
      execPath: process.execPath,
      harperBinPath: join(dir, "harper.js"),
      workingDirectory: dir,
      httpPort,
      opsNetworkPort,
      setConfig: "{}",
      port: httpPort,
      adminPassPath: join(dir, "admin-pass"),
      liveInstance: true,
    };
  }

  test("init's plist writer: an instance whose ops port is not HTTP-1 is proved on its bind and gets the pass file", async () => {
    const instance = await harperShapedApart();
    const dir = tempDir("flair-3232-r2-launchd-");
    const result = await writeInitLaunchdPlist(writerOptions(dir, instance.httpPort, `127.0.0.1:${instance.opsPort}`));
    expect(result.kind, JSON.stringify(result)).toBe("written");
    expect(existsSync(join(dir, "admin-pass"))).toBe(true);
    expect(instance.requests().map((r) => [r.path, r.scheme])).toEqual([["/FederationPeers", "Basic"]]);
  }, 30_000);

  test("init's plist writer: a bind naming another instance's ops port is refused, and no pass file is written", async () => {
    const target = await harperShapedApart();
    const other = await harperShapedApart();
    const dir = tempDir("flair-3232-r2-launchd-");
    const result = await writeInitLaunchdPlist(writerOptions(dir, target.httpPort, `127.0.0.1:${other.opsPort}`));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.detail).toContain("are held by different processes");
    expect(existsSync(join(dir, "admin-pass"))).toBe(false);
    expect(withAuth(target.requests())).toEqual([]);
    expect(withAuth(other.requests())).toEqual([]);
  }, 30_000);

  test("doctor's credential step: an instance whose ops port is not HTTP-1 is proved on Harper's recorded bind", async () => {
    const instance = await harperShapedApart();
    const homeDir = home();
    process.env.HOME = homeDir;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(instance.httpPort, { operationsApi: { network: { port: `127.0.0.1:${instance.opsPort}` } } }, "/fixture/flair.plist");
    expect(result).toBeNull();
    expect(existsSync(join(homeDir, ".flair", "admin-pass"))).toBe(true);
    expect(instance.requests().map((r) => [r.path, r.scheme])).toEqual([["/FederationPeers", "Basic"]]);
  }, 30_000);

  test.each(["ops", "", "127.0.0.1:", "127.0.0.1:0"])("doctor's credential step: a recorded bind %p is refused before any request", async (bind) => {
    const instance = await harperShapedAdjacent();
    const homeDir = home();
    process.env.HOME = homeDir;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(instance.httpPort, { operationsApi: { network: { port: bind } } }, "/fixture/flair.plist");
    expect(result).toMatchObject({ kind: "refused", reason: "missing-credential" });
    const detail = (result as { detail: string }).detail;
    expect(detail).toContain("Harper's recorded ops bind (operationsApi.network.port) is not a port or host:port");
    expect(detail).toContain("then re-run 'flair doctor --fix'");
    expect(existsSync(join(homeDir, ".flair", "admin-pass"))).toBe(false);
    expect(instance.requests()).toEqual([]);
  }, 30_000);

  test("init's plist writer: a malformed ops bind is refused before any request", async () => {
    const instance = await harperShapedAdjacent();
    const dir = tempDir("flair-3232-r2-launchd-");
    const result = await writeInitLaunchdPlist(writerOptions(dir, instance.httpPort, "ops"));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.detail).toContain("its ops bind (OPERATIONSAPI_NETWORK_PORT) is not a port or host:port");
    expect(existsSync(join(dir, "admin-pass"))).toBe(false);
    expect(instance.requests()).toEqual([]);
  }, 30_000);

  test("init's plist writer and doctor's credential step: HTTP 503 reports unverified without 'Run flair init', HTTP 401 and 403 report rejected", async () => {
    for (const [status, expectedKind] of [[503, "unverified"], [401, "rejected"], [403, "rejected"]] as const) {
      const upstream = await foreign({ federationPeersStatus: status });
      const instance = await harperShapedApart(upstream.baseUrl);
      const dir = tempDir(`flair-3326-launchd-${status}-`);
      const opts = writerOptions(dir, instance.httpPort, `127.0.0.1:${instance.opsPort}`);
      const writeResult = await writeInitLaunchdPlist(opts);
      expect(writeResult.kind).toBe("refused");
      const writeDetail = (writeResult as { detail: string }).detail;
      expect(existsSync(opts.plistPath)).toBe(false);
      expect(existsSync(join(dir, "admin-pass"))).toBe(false);
      expect(writeDetail).toContain(`HTTP ${status}`);
      if (expectedKind === "unverified") {
        expect(writeDetail).toContain("could not verify the admin credential");
        expect(writeDetail).not.toContain("Run 'flair init'");
      } else {
        expect(writeDetail).toContain("does not authenticate");
        expect(writeDetail).toContain("Run 'flair init'");
      }

      const homeDir = home();
      process.env.HOME = homeDir;
      process.env.FLAIR_ADMIN_PASS = "stub-pass";
      const repairPlistPath = join(homeDir, "flair.plist");
      const repairResult = await materializeRepairAdminPass(
        instance.httpPort,
        { operationsApi: { network: { port: `127.0.0.1:${instance.opsPort}` } } },
        repairPlistPath,
      );
      expect(repairResult).toMatchObject({ kind: "refused", reason: "missing-credential" });
      const repairDetail = (repairResult as { detail: string }).detail;
      expect(existsSync(repairPlistPath)).toBe(false);
      expect(existsSync(join(homeDir, ".flair", "admin-pass"))).toBe(false);
      expect(repairDetail).toContain(`HTTP ${status}`);
      if (expectedKind === "unverified") {
        expect(repairDetail).toContain("could not verify the credential");
        expect(repairDetail).not.toContain("Run 'flair init'");
      } else {
        expect(repairDetail).toContain("does not authenticate");
        expect(repairDetail).toContain("Run 'flair init'");
      }
    }
  }, 30_000);
});

// ─── round 2: --ops-target through the built CLI ────────────────────────────

describe("--ops-target names the ops endpoint the check pairs with the HTTP one", () => {
  test("the instance serving that ops endpoint receives the request with the admin credential", async () => {
    ensureCliBuild();
    const instance = await harperShapedApart();
    const result = await runCli(["federation", "status", "--json", "--ops-target", `http://127.0.0.1:${instance.opsPort}`], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(withAuth(instance.requests()).map((r) => [r.method, r.path, r.scheme])[0], detail).toEqual(["GET", "/FederationInstance", "Basic"]);
    expect(result.stderr, detail).not.toContain(REFUSED);
  }, 40_000);

  test("another instance's ops endpoint is refused, and neither instance receives the guarded request", async () => {
    ensureCliBuild();
    const target = await harperShapedApart();
    const other = await harperShapedApart();
    const result = await runCli(["federation", "status", "--json", "--ops-target", `http://127.0.0.1:${other.opsPort}`], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${target.httpPort}`, FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.stderr + result.stdout, detail).toContain("are held by different processes");
    expect(withAuth(target.requests()).filter((r) => r.path.startsWith("/Federation")), detail).toEqual([]);
    expect(withAuth(other.requests()).filter((r) => r.path.startsWith("/Federation")), detail).toEqual([]);
    // The check refuses before any send, so the other instance receives no request carrying an Authorization header either.
    expect(withAuth(other.requests()), detail).toEqual([]);
  }, 40_000);
});

// ─── round 2: status deep --bootstrap and flair keys, through the helper ─────

/** A /HealthDetail body naming one agent and one Instance id. */
const DETAIL = { version: "0.63.1", agents: { names: ["agent-a"] }, federation: { instance: { id: "flair_1111aaaa" } } };

describe("status deep --bootstrap (a REST send through the helper)", () => {
  test.skipIf(!LAN)("a non-loopback destination receives no password; the bootstrap request arrives signed", async () => {
    ensureCliBuild();
    const http = await foreign({ host: LAN!, detail: DETAIL });
    const dir = home();
    writeAgentKey(dir, "agent-a");
    const result = await runCli(["status", "deep", "--bootstrap", "--json"], {
      HOME: dir, FLAIR_URL: http.baseUrl, FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(0);
    expect(http.requests.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(http.requests.filter((r) => r.path === "/BootstrapMemories"), detail).toEqual([{ method: "POST", path: "/BootstrapMemories", scheme: "TPS-Ed25519" }]);
    expect(result.stdout, detail).toContain('"agent-a"');
    expect(result.stderr, detail).not.toContain("stub-pass");
  }, 40_000);

  test("a foreign local listener and no agent key: nothing is sent with the password, nothing is measured, and the command exits 0", async () => {
    ensureCliBuild();
    const http = await foreign({ detail: DETAIL });
    const result = await runCli(["status", "deep", "--bootstrap", "--json"], {
      HOME: home(), FLAIR_URL: http.baseUrl, FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify({ result, requests: http.requests });
    expect(result.code, detail).toBe(0);
    expect(withAuth(http.requests), detail).toEqual([]);
    expect(http.requests.filter((r) => r.path === "/BootstrapMemories"), detail).toEqual([]);
    expect(JSON.parse(result.stdout).bootstrapBytes, detail).toEqual({});
  }, 40_000);

  test("a foreign local listener rejects the signing agent's own signed bootstrap: the command exits 1 naming the refusal", async () => {
    ensureCliBuild();
    const http = await foreign({ detail: DETAIL, rejectSignatureOn: "/BootstrapMemories" });
    const dir = home();
    writeAgentKey(dir, "agent-a");
    const result = await runCli(["status", "deep", "--bootstrap", "--json"], {
      HOME: dir, FLAIR_URL: http.baseUrl, FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify({ result, requests: http.requests });
    expect(result.code, detail).toBe(1);
    expect(result.stderr, detail).toContain(REFUSED);
    expect(http.requests.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(http.requests.filter((r) => r.path === "/BootstrapMemories"), detail).toEqual([{ method: "POST", path: "/BootstrapMemories", scheme: "TPS-Ed25519" }]);
    expect(result.stdout, detail).not.toContain("bootstrapBytes");
  }, 40_000);

  test("a provable instance receives the bootstrap request with the admin password", async () => {
    ensureCliBuild();
    const upstream = await foreign({ detail: DETAIL });
    const instance = await startHarperShapedInstance(tempDir("flair-3232-r2-instance-"), {}, upstream.baseUrl);
    stops.push(instance.stop);
    const result = await runCli(["status", "deep", "--bootstrap", "--json"], {
      HOME: home(), FLAIR_URL: `http://127.0.0.1:${instance.httpPort}`, FLAIR_OPS_PORT: String(instance.opsPort), FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(0);
    expect(instance.requests().map((r) => [r.method, r.path, r.scheme]), detail).toEqual([
      ["GET", "/Health", ""],
      ["GET", "/HealthDetail", "Basic"],
      ["POST", "/BootstrapMemories", "Basic"],
    ]);
  }, 40_000);
});

describe("flair keys prune (a REST read and an operations-API read through the helper)", () => {
  /** A keys directory with one node-shaped seed, so the instance's Instance rows are read. */
  function keysHome(withAgentKey: boolean): string {
    const dir = home();
    mkdirSync(join(dir, ".flair", "keys"), { recursive: true });
    writeFileSync(join(dir, ".flair", "keys", "flair_deadbeef.key"), Buffer.alloc(60, 42), { mode: 0o600 });
    if (withAgentKey) writeAgentKey(dir, "agent-a");
    return dir;
  }

  test.skipIf(!LAN)("a non-loopback destination receives no password", async () => {
    ensureCliBuild();
    const http = await foreign({ host: LAN!, detail: DETAIL });
    const result = await runCli(["keys", "prune", "--instance", http.baseUrl], {
      HOME: keysHome(true), FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(http.requests.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
  }, 40_000);

  test("a foreign local listener: /HealthDetail goes signed, the ops read is refused, and prune exits 1", async () => {
    ensureCliBuild();
    let http: Foreign | undefined;
    let ops: Foreign | undefined;
    for (let attempt = 0; attempt < 10 && ops === undefined; attempt++) {
      const [httpPort, opsPort] = await freeAdjacentPortPair();
      try {
        http = await foreign({ port: httpPort, detail: DETAIL });
        ops = await foreign({ port: opsPort, other: [{ id: "flair_1111aaaa" }] });
      } catch (err) {
        if ((err as { code?: string }).code !== "EADDRINUSE") throw err;
        http?.close();
        http = undefined;
      }
    }
    const result = await runCli(["keys", "prune", "--instance", http!.baseUrl, "--port", String(http!.port)], {
      HOME: keysHome(true), FLAIR_AGENT_ID: "agent-a", FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(1);
    expect(result.stderr, detail).toContain(REFUSED);
    expect(http!.requests.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(http!.requests.filter((r) => r.path === "/HealthDetail"), detail).toEqual([{ method: "GET", path: "/HealthDetail", scheme: "TPS-Ed25519" }]);
    expect(ops!.requests, detail).toEqual([]);
  }, 40_000);

  test("a provable instance receives both reads with the admin password", async () => {
    ensureCliBuild();
    const upstream = await foreign({ detail: DETAIL });
    const opsUpstream = await foreign({ other: [{ id: "flair_1111aaaa" }] });
    const front = await startHarperShapedFront(tempDir("flair-3232-r2-front-"), upstream.baseUrl, opsUpstream.baseUrl);
    stops.push(front.stop);
    const result = await runCli(["keys", "prune", "--instance", front.url, "--port", String(front.httpPort)], {
      HOME: keysHome(false), FLAIR_ADMIN_PASS: "stub-pass",
    });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(0);
    expect(upstream.requests.map((r) => [r.path, r.scheme]), detail).toEqual([["/HealthDetail", "Basic"]]);
    expect(opsUpstream.requests.length, detail).toBeGreaterThan(0);
    expect(opsUpstream.requests.every((r) => r.scheme === "Basic"), detail).toBe(true);
  }, 40_000);
});

// ─── round 2: mcp enable --dry-run ──────────────────────────────────────────

describe("mcp enable --dry-run", () => {
  test("with FLAIR_ADMIN_PASS set, the target receives no request", async () => {
    ensureCliBuild();
    const target = await foreign();
    const result = await runCli([
      "mcp", "enable", "--dry-run", "--instance", target.baseUrl, "--issuer", "https://host-a.example",
      "--idp-client-id", "client-a", "--idp-client-secret", "fixture-secret", "--idp-subject", "agent-a",
      "--secrets-mechanism", "env-file",
    ], { HOME: home(), FLAIR_URL: target.baseUrl, FLAIR_ADMIN_PASS: "stub-pass" });
    const detail = JSON.stringify(result);
    expect(result.code, detail).toBe(0);
    expect(result.stdout, detail).toContain("dry run");
    expect(target.requests, detail).toEqual([]);
  }, 40_000);
});
