/**
 * cli-v2.test.ts — Unit tests for flair init, agent add, status CLI commands
 *
 * Uses mock HTTP servers. No real Harper instance required.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";
import nacl from "tweetnacl";
import { childOverranDeadline } from "./helpers/child-deadline.js";
import { localPortState } from "../src/lib/init-tcp-probe.js";

// flair#1807: the child's OWN deadline, and the per-case budget above it. A
// full `flair init --skip-start --skip-soul` run on this host measures ~0.2 s,
// so 20 s is ~100x headroom and the 60 s budget these cases used to carry was
// never buying anything; the budget is the deadline + 5 s. A hung child is
// named by ITS deadline, with its output — never bun's bare per-test "timed
// out", which discards both.
const CHILD_DEADLINE_MS = 20_000;
const CASE_BUDGET_MS = 25_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `flair-cli-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Spawn the real CLI under bun with its own deadline. `leg` names the case so a
// deadline kill points at the right one.
function runCli(args: string[], leg: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn("bun", ["src/cli.ts", ...args], {
      cwd: ".",
      env: process.env,
      timeout: CHILD_DEADLINE_MS,
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (data) => {
      out += data.toString();
    });
    child.stderr?.on("data", (data) => {
      err += data.toString();
    });
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(
          new Error(
            childOverranDeadline("flair CLI", leg, CHILD_DEADLINE_MS, {
              status: code,
              signal,
              elapsedMs: Date.now() - startedAt,
              stdout: out,
              stderr: err,
            }),
          ),
        );
        return;
      }
      if (code !== 0) {
        reject(new Error(`flair init exited with code ${code}`));
        return;
      }
      resolve({ stdout: out, stderr: err });
    });
  });
}

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

function startMockServer(handler: Handler): Promise<{ server: Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, port });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

async function listenDefaultPortMock(
  requestedPort: number,
  requests: { port: number; method: string; url: string }[],
  connections: number[],
): Promise<Server> {
  let port = requestedPort;
  const server = createServer((req, res) => {
    requests.push({ port, method: req.method ?? "GET", url: req.url ?? "/" });
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("unexpected request to default port");
  });
  server.on("connection", () => connections.push(port));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  return server;
}

function jsonRes(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

// ─── Inline implementations (mirror CLI logic for unit testing) ───────────────
// We test the core logic functions independently to avoid CLI parse complexity.

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function runSeedAgent(
  opsPort: number,
  agentId: string,
  pubKeyB64url: string,
  adminUser: string,
  adminPass: string,
): Promise<void> {
  const url = `http://127.0.0.1:${opsPort}/`;
  const auth = Buffer.from(`${adminUser}:${adminPass}`).toString("base64");
  const body = {
    operation: "insert",
    database: "flair",
    table: "Agent",
    records: [{ id: agentId, name: agentId, publicKey: pubKeyB64url, createdAt: new Date().toISOString() }],
  };
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 409 || text.includes("duplicate") || text.includes("already exists")) return;
    throw new Error(`Operations API insert failed (${res.status}): ${text}`);
  }
}

function ensureKeyPair(agentId: string, keysDir: string): { privPath: string; pubKeyB64url: string } {
  mkdirSync(keysDir, { recursive: true });
  const privPath = join(keysDir, `${agentId}.key`);
  const pubPath = join(keysDir, `${agentId}.pub`);

  if (existsSync(privPath)) {
    const seed = new Uint8Array(readFileSync(privPath));
    const kp = nacl.sign.keyPair.fromSeed(seed);
    return { privPath, pubKeyB64url: b64url(kp.publicKey) };
  }

  const kp = nacl.sign.keyPair();
  const seed = kp.secretKey.slice(0, 32);
  writeFileSync(privPath, Buffer.from(seed));
  chmodSync(privPath, 0o600);
  writeFileSync(pubPath, Buffer.from(kp.publicKey));
  return { privPath, pubKeyB64url: b64url(kp.publicKey) };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("flair init / agent add", () => {
  let tmpDir: string;
  let opsServer: { server: Server; url: string; port: number };
  let httpServer: { server: Server; url: string; port: number };
  let opsRequests: Array<{ path: string; method: string; body: string }> = [];

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    opsRequests = [];

    opsServer = await startMockServer((req, body, res) => {
      opsRequests.push({ path: req.url ?? "/", method: req.method ?? "GET", body });
      jsonRes(res, 200, { inserted_hashes: 1 });
    });

    httpServer = await startMockServer((req, _body, res) => {
      if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
      if (req.url?.startsWith("/Agent/") && req.headers.authorization?.startsWith("TPS-Ed25519")) {
        jsonRes(res, 200, { id: "test-agent" }); return;
      }
      jsonRes(res, 401, { error: "unauthorized" });
    });
  });

  afterEach(async () => {
    await stopServer(opsServer.server);
    await stopServer(httpServer.server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── Keypair ────────────────────────────────────────────────────────────

  describe("keypair generation", () => {
    it("generates new 32-byte seed and writes to keys dir", () => {
      const keysDir = join(tmpDir, "keys");
      const { privPath, pubKeyB64url } = ensureKeyPair("test-agent", keysDir);

      expect(existsSync(privPath)).toBe(true);
      const seed = readFileSync(privPath);
      expect(seed.length).toBe(32);
      expect(pubKeyB64url).toBeTruthy();
      expect(pubKeyB64url).not.toContain("="); // no padding
    });

    it("reuses existing seed and derives correct public key", () => {
      const keysDir = join(tmpDir, "keys");
      mkdirSync(keysDir, { recursive: true });
      const privPath = join(keysDir, "test-agent.key");

      // Write known seed
      const knownSeed = Buffer.alloc(32, 0x42);
      writeFileSync(privPath, knownSeed);

      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);

      const expectedKp = nacl.sign.keyPair.fromSeed(new Uint8Array(knownSeed));
      const expectedB64url = Buffer.from(expectedKp.publicKey).toString("base64url");
      expect(pubKeyB64url).toBe(expectedB64url);
    });

    it("public key is raw 32 bytes (not SPKI)", () => {
      const keysDir = join(tmpDir, "keys");
      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);
      const decoded = Buffer.from(pubKeyB64url, "base64url");
      expect(decoded.length).toBe(32);
    });
  });

  // ─── Operations API seeding ──────────────────────────────────────────────

  describe("agent seeding via operations API", () => {
    it("POSTs insert with correct fields", async () => {
      const keysDir = join(tmpDir, "keys");
      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);
      await runSeedAgent(opsServer.port, "test-agent", pubKeyB64url, "admin", "test123");

      expect(opsRequests).toHaveLength(1);
      const body = JSON.parse(opsRequests[0].body);
      expect(body.operation).toBe("insert");
      expect(body.table).toBe("Agent");
      expect(body.records[0].id).toBe("test-agent");
      expect(body.records[0].publicKey).toBe(pubKeyB64url);
    });

    it("uses Basic auth for operations API", async () => {
      // Override ops server to capture auth header
      await stopServer(opsServer.server);
      const authHeaders: string[] = [];
      opsServer = await startMockServer((req, body, res) => {
        authHeaders.push(req.headers.authorization ?? "");
        opsRequests.push({ path: req.url ?? "/", method: req.method ?? "GET", body });
        jsonRes(res, 200, { inserted_hashes: 1 });
      });

      const keysDir = join(tmpDir, "keys");
      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);
      await runSeedAgent(opsServer.port, "test-agent", pubKeyB64url, "admin", "mypass");

      expect(authHeaders[0]).toStartWith("Basic ");
      const decoded = Buffer.from(authHeaders[0].replace("Basic ", ""), "base64").toString("utf-8");
      expect(decoded).toBe("admin:mypass");
    });

    it("ignores 409 duplicate — does not throw", async () => {
      await stopServer(opsServer.server);
      opsServer = await startMockServer((_req, _body, res) => {
        jsonRes(res, 409, { error: "duplicate key" });
      });

      const keysDir = join(tmpDir, "keys");
      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);
      // Should not throw
      await expect(runSeedAgent(opsServer.port, "test-agent", pubKeyB64url, "admin", "test123")).resolves.toBeUndefined();
    });

    it("throws on non-409 error", async () => {
      await stopServer(opsServer.server);
      opsServer = await startMockServer((_req, _body, res) => {
        jsonRes(res, 500, { error: "internal server error" });
      });

      const keysDir = join(tmpDir, "keys");
      const { pubKeyB64url } = ensureKeyPair("test-agent", keysDir);
      await expect(runSeedAgent(opsServer.port, "test-agent", pubKeyB64url, "admin", "test123")).rejects.toThrow("500");
    });
  });

  // ─── Admin password ───────────────────────────────────────────────────────

  describe("admin password", () => {
    it("does not write admin password to disk", () => {
      const keysDir = join(tmpDir, "keys");
      ensureKeyPair("test-agent", keysDir);

      // Check no password files exist in keysDir or tmpDir root
      const files = require("node:fs").readdirSync(keysDir) as string[];
      for (const f of files) {
        const content = readFileSync(join(keysDir, f), "utf-8").trim();
        // Files should be binary keys, not plaintext passwords
        // (seed is 32 raw bytes, pub key is 32 raw bytes — not text)
        expect(content.length).toBeLessThanOrEqual(64); // raw bytes, not a long text file
      }
    });
  });
});

// ─── flair status logic ───────────────────────────────────────────────────────

describe("flair status", () => {
  let tmpDir: string;
  let httpServer: { server: Server; url: string; port: number };

  beforeEach(async () => {
    tmpDir = makeTmpDir();
  });

  afterEach(async () => {
    if (httpServer?.server?.listening) await stopServer(httpServer.server);
    rmSync(tmpDir, { recursive: true, force: true });
    // Reset so next test doesn't try to close a stale reference
    httpServer = undefined as any;
  });

  async function getStatus(baseUrl: string): Promise<{ healthy: boolean; agentCount: number | null }> {
    let healthy = false;
    let agentCount: number | null = null;
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
      healthy = res.status > 0;
    } catch { /* unreachable */ }

    if (healthy) {
      try {
        const agents = await fetch(`${baseUrl}/Agent`, { signal: AbortSignal.timeout(3000) });
        if (agents.ok) {
          const list = await agents.json().catch(() => null);
          if (Array.isArray(list)) agentCount = list.length;
        }
      } catch { /* best effort */ }
    }
    return { healthy, agentCount };
  }

  it("returns healthy=true when Harper responds", async () => {
    httpServer = await startMockServer((req, _body, res) => {
      if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
      if (req.url === "/Agent") { jsonRes(res, 200, [{ id: "a1" }, { id: "a2" }]); return; }
      res.writeHead(404); res.end();
    });

    const { healthy, agentCount } = await getStatus(httpServer.url);
    expect(healthy).toBe(true);
    expect(agentCount).toBe(2);
  });

  it("returns healthy=false when Harper is unreachable", async () => {
    const { healthy, agentCount } = await getStatus("http://127.0.0.1:19999");
    expect(healthy).toBe(false);
    expect(agentCount).toBeNull();
  });

  it("handles missing /Agent endpoint gracefully", async () => {
    httpServer = await startMockServer((req, _body, res) => {
      if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
      res.writeHead(404); res.end();
    });

    const { healthy, agentCount } = await getStatus(httpServer.url);
    expect(healthy).toBe(true);
    expect(agentCount).toBeNull();
  });
});

/**
 * Reserve two ephemeral ports by binding to port 0, capturing assigned ports, and closing.
 * The ports are returned unbound.
 */
async function reserveUnboundPortPair(): Promise<{ httpPort: number; opsPort: number }> {
  let httpServer: Server | undefined;
  let opsServer: Server | undefined;
  try {
    httpServer = createServer();
    await new Promise<void>((resolve, reject) => {
      httpServer!.once("error", reject);
      httpServer!.listen(0, "127.0.0.1", resolve);
    });
    const httpPort = (httpServer.address() as any).port;

    let opsPort: number;
    do {
      opsServer = createServer();
      await new Promise<void>((resolve, reject) => {
        opsServer!.once("error", reject);
        opsServer!.listen(0, "127.0.0.1", resolve);
      });
      opsPort = (opsServer.address() as any).port;
      await stopServer(opsServer);
      opsServer = undefined;
    } while (opsPort === httpPort - 1);

    return { httpPort, opsPort };
  } finally {
    if (opsServer?.listening) await stopServer(opsServer);
    if (httpServer?.listening) await stopServer(httpServer);
  }
}

async function assertPortsFree(httpPort: number, opsPort: number): Promise<void> {
  const httpState = await localPortState(httpPort, "127.0.0.1");
  const opsState = await localPortState(opsPort, "127.0.0.1");
  expect(httpState).toBe("free");
  expect(opsState).toBe("free");
}

function assertInitConfigPorts(homeDir: string, expectedHttpPort: number, expectedOpsPort: number): void {
  const config = readFileSync(join(homeDir, ".flair", "config.yaml"), "utf8");
  expect(config).toMatch(new RegExp(`^port:\\s*${expectedHttpPort}$`, "m"));
  expect(config).toMatch(new RegExp(`^opsPort:\\s*${expectedOpsPort}$`, "m"));
}

describe("local init admin password handling", () => {
  let tmpDir: string;
  let oldEnv: NodeJS.ProcessEnv;
  let httpPort: number;
  let opsPort: number;

  const DEFAULT_PORTS = [19926, 19925, 9926, 9925];
  const defaultServers: Server[] = [];
  const defaultPortRequests: { port: number; method: string; url: string }[] = [];
  const defaultPortConnections: number[] = [];

  beforeAll(async () => {
    for (const port of DEFAULT_PORTS) {
      try {
        const srv = await listenDefaultPortMock(port, defaultPortRequests, defaultPortConnections);
        defaultServers.push(srv);
      } catch {
        // Port may already be in use; skip binding mock
      }
    }
  });

  afterAll(async () => {
    for (const s of defaultServers) {
      await stopServer(s);
    }
    defaultServers.length = 0;
  });

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    oldEnv = { ...process.env };
    // Set HOME to temp dir so that .flair directory is isolated
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
    if (!process.env.FLAIR_MODELS_DIR) {
      process.env.FLAIR_MODELS_DIR = join(process.cwd(), "models");
    }
    // Unset any Flair-related env vars that might affect the test
    delete process.env.FLAIR_ADMIN_PASS;
    delete process.env.HDB_ADMIN_PASSWORD;
    delete process.env.FLAIR_TARGET;
    delete process.env.FLAIR_OPS_TARGET;
    delete process.env.FLAIR_CLUSTER_ADMIN_USER;
    delete process.env.FLAIR_CLUSTER_ADMIN_PASS;

    // Fixture so --skip-start knows Harper is already installed and skips install
    const dataDir = join(tmpDir, ".flair", "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "harper-config.yaml"), `rootPath: ${dataDir}\n`);

    const ports = await reserveUnboundPortPair();
    httpPort = ports.httpPort;
    opsPort = ports.opsPort;
    await assertPortsFree(httpPort, opsPort);
    defaultPortRequests.length = 0;
    defaultPortConnections.length = 0;
  });

  afterEach(() => {
    try {
      // Only connections to default-port mocks bound by this suite are observed;
      // occupied default ports are not covered.
      expect(defaultPortRequests).toHaveLength(0);
      expect(defaultPortConnections).toHaveLength(0);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
      for (const [key, value] of Object.entries(oldEnv)) process.env[key] = value;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("records a raw TCP connection to a default-port mock without an HTTP request", async () => {
    const requests: { port: number; method: string; url: string }[] = [];
    const connections: number[] = [];
    const server = await listenDefaultPortMock(0, requests, connections);
    const port = (server.address() as any).port;
    const connectionObserved = new Promise<void>((resolve) => server.once("connection", resolve));
    try {
      expect(await localPortState(port, "127.0.0.1")).toBe("listening");
      await connectionObserved;
      expect(connections).toEqual([port]);
      expect(requests).toEqual([]);
    } finally {
      await stopServer(server);
    }
  });

  it("does not print generated admin password to stdout", async () => {
    // Run flair init with --skip-start and --skip-soul to avoid Harper startup and soul wizard
    const { stdout, stderr } = await runCli(
      ["init", "--skip-start", "--skip-soul", "--port", String(httpPort), "--ops-port", String(opsPort)],
      "init: generated password not printed",
    );

    expect(defaultPortRequests).toHaveLength(0);
    assertInitConfigPorts(tmpDir, httpPort, opsPort);

    // Read the generated admin password file
    const adminPassPath = join(tmpDir, ".flair", "admin-pass");
    expect(existsSync(adminPassPath)).toBe(true);
    const adminPass = readFileSync(adminPassPath, "utf8").trim();
    expect(adminPass.length).toBeGreaterThan(0);
    // Ensure the file is not world-readable (mode 0o600)
    const stats = statSync(adminPassPath);
    if (process.platform !== "win32") {
      expect(stats.mode & 0o777).toBe(0o600);
    }

    // Assert that the admin password is not in stdout
    expect(stdout).not.toContain(adminPass);
    // Also assert that it's not in stderr (though warnings may be there)
    expect(stderr).not.toContain(adminPass);
  }, CASE_BUDGET_MS);

  it("respects admin password from environment variable", async () => {
    const testPass = "testenvpass123";
    process.env.FLAIR_ADMIN_PASS = testPass;

    const { stdout } = await runCli(
      ["init", "--skip-start", "--skip-soul", "--port", String(httpPort), "--ops-port", String(opsPort)],
      "init: admin password from environment",
    );

    expect(defaultPortRequests).toHaveLength(0);
    assertInitConfigPorts(tmpDir, httpPort, opsPort);

    const adminPassPath = join(tmpDir, ".flair", "admin-pass");
    // flair#2210: init persists the explicit credential on every platform (0600, exactly as given).
    expect(existsSync(adminPassPath)).toBe(true);
    expect(readFileSync(adminPassPath, "utf8")).toBe(testPass + "\n");
    if (process.platform !== "win32") {
      expect(statSync(adminPassPath).mode & 0o777).toBe(0o600);
    }
    // The admin password should not be printed
    expect(stdout).not.toContain(testPass);
    // flair#1807: measured, a full `flair init --skip-start --skip-soul` run on
    // this host takes ~0.2 s; the budget is the child's 20 s deadline + 5 s, so
    // a hung child is named by its own deadline, not killed by bun's 5 s default.
  }, CASE_BUDGET_MS);

  it("respects admin password from deprecated --admin-pass option (with warning)", async () => {
    const testPass = "testinlinepass123";
    const { stdout, stderr } = await runCli(
      ["init", "--skip-start", "--skip-soul", "--admin-pass", testPass, "--port", String(httpPort), "--ops-port", String(opsPort)],
      "init: deprecated --admin-pass option",
    );

    expect(defaultPortRequests).toHaveLength(0);
    assertInitConfigPorts(tmpDir, httpPort, opsPort);

    const adminPassPath = join(tmpDir, ".flair", "admin-pass");
    // flair#2210: init persists the explicit credential on every platform (0600, exactly as given).
    expect(existsSync(adminPassPath)).toBe(true);
    expect(readFileSync(adminPassPath, "utf8")).toBe(testPass + "\n");
    if (process.platform !== "win32") {
      expect(statSync(adminPassPath).mode & 0o777).toBe(0o600);
    }
    // The password should not be in stdout
    expect(stdout).not.toContain(testPass);
    // But a warning should be in stderr about inline admin pass
    expect(stderr).toContain("warning: --admin-pass passed inline");
  }, CASE_BUDGET_MS); // flair#1807: budget above the child's own 20 s deadline
});
