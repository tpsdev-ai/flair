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
import { join } from "node:path";
import { InstanceGuardRefusal, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { proveAdminPassAgainstInstance, resetCommandOpsFlags, writeInitLaunchdPlist } from "../../src/cli.ts";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { freeAdjacentPortPair, startHarperShapedInstance, type HarperShapedInstance } from "../helpers/harper-shaped-instance.ts";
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

/** A foreign endpoint: answers /Health, /HealthDetail and every other route with a convincing 200. */
async function foreign(): Promise<Foreign> {
  const requests: Foreign["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.on("data", () => {});
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ method: req.method ?? "", path, scheme: (req.headers.authorization ?? "").split(" ")[0] });
      const body = path === "/HealthDetail"
        ? { version: "0.63.1", pid: 4242, rem: { lastLightAt: "2026-12-01T00:00:00.000Z", nightlyEnabled: true, pendingCandidates: 3 } }
        : path === "/Memory" ? [{ id: "m1", agentId: "agent-a", content: "a convincing memory" }] : { ok: true };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  stops.push(close);
  return { port, baseUrl: `http://127.0.0.1:${port}`, requests, close };
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function harperShaped(ports: { httpPort?: number; opsPort?: number } = {}): Promise<HarperShapedInstance> {
  const instance = await startHarperShapedInstance(tempDir("flair-3232-1b-instance-"), ports);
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

describe("--ops-port names the ops endpoint the check pairs with the HTTP one", () => {
  /** A Harper-shaped instance whose ops port is not its HTTP port minus one, so only --ops-port names it. */
  async function harperShapedApart(): Promise<HarperShapedInstance> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const instance = await harperShaped();
      if (instance.opsPort !== instance.httpPort - 1) return instance;
    }
    throw new Error("five Harper-shaped instances in a row had adjacent ports");
  }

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
  // These cases name the ops port in FLAIR_OPS_PORT, outside any command, so
  // no --ops-port an earlier in-process command recorded applies.
  beforeEach(() => resetCommandOpsFlags());
  afterEach(() => {
    if (savedOpsPort === undefined) delete process.env.FLAIR_OPS_PORT;
    else process.env.FLAIR_OPS_PORT = savedOpsPort;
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
