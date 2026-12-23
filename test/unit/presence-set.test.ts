/**
 * presence-set.test.ts — Unit tests for `flair presence set` CLI subcommand
 *
 * Uses mock HTTP servers. No real Harper instance required.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";
import nacl from "tweetnacl";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

// flair#1807: the spawned CLI's OWN deadline, and the per-case budget above it.
// A hung child is named by ITS deadline, with its captured output — never bun's
// bare per-test "timed out".
const CHILD_DEADLINE_MS = 20_000;
const CASE_BUDGET_MS = 25_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `flair-presence-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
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
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, port });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

function jsonRes(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function writeAgentKey(keysDir: string, agentId: string): { pubKeyB64url: string } {
  const kp = nacl.sign.keyPair();
  const seed = kp.secretKey.slice(0, 32);
  writeFileSync(join(keysDir, `${agentId}.key`), Buffer.from(seed));
  chmodSync(join(keysDir, `${agentId}.key`), 0o600);
  const pubKeyPath = join(keysDir, `${agentId}.pub`);
  writeFileSync(pubKeyPath, Buffer.from(kp.publicKey));
  return { pubKeyB64url: b64url(kp.publicKey) };
}

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const cliPath = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, ...env };
    const child = spawn(nodeBin({ env: childEnv }), [cliPath, ...args], {
      env: childEnv,
      stdio: ["inherit", "pipe", "pipe"],
      timeout: 20_000, // literal so the spawn-budget gate reads a child deadline
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(
          new Error(
            childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, {
              status: code,
              signal,
              elapsedMs: Date.now() - startedAt,
              stdout,
              stderr,
            }),
          ),
        );
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("flair presence set", () => {
  let tmpDir: string;
  let keysDir: string;

  // Ensure dist/cli.js is fresh. Owns its dependency so this works in any CI
  // job, but builds AT MOST ONCE per lane (flair#1807) — see
  // test/helpers/build-cli-once.ts.
  beforeAll(() => {
    ensureCliBuild();
  }, 120_000);

  beforeEach(() => {
    tmpDir = makeTmpDir();
    keysDir = join(tmpDir, "keys");
    mkdirSync(keysDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects missing --activity", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { stderr, code } = await runCli(
      ["presence", "set", "--task", "hello"],
      { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("--activity is required");
  }, 60_000);

  it("rejects invalid activity value", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { stderr, code } = await runCli(
      ["presence", "set", "--activity", "sleeping", "--task", "napping"],
      { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("invalid activity");
  }, 60_000);

  it("rejects task exceeding 120 chars", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    const longTask = "a".repeat(121);

    const { stderr, code } = await runCli(
      ["presence", "set", "--activity", "coding", "--task", longTask],
      { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("120 character limit");
  }, 60_000);

  it("rejects task exactly 121 chars", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    const longTask = "x".repeat(121);

    const { stderr, code } = await runCli(
      ["presence", "set", "--activity", "coding", "--task", longTask],
      { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("120 character limit");
  }, 60_000);

  it("accepts task exactly 120 chars", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    const exactTask = "x".repeat(120);

    const { server, url } = await startMockServer((req, body, res) => {
      const parsed = JSON.parse(body);
      expect(parsed.activity).toBe("coding");
      expect(parsed.currentTask).toBe(exactTask);
      jsonRes(res, 200, { ok: true, agentId, presenceStatus: "active" });
    });

    try {
      const { stdout, code } = await runCli(
        ["presence", "set", "--activity", "coding", "--task", exactTask],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );

      expect(code).toBe(0);
      expect(stdout).toContain("Presence updated");
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("accepts activity 'waiting' with a 120-character task and posts it", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    const exactTask = "w".repeat(120);
    const requests: Array<{ method?: string; url?: string; body?: any }> = [];

    const { server, url } = await startMockServer((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      jsonRes(res, 200, { ok: true, agentId, presenceStatus: "active" });
    });

    try {
      const { code } = await runCli(
        ["presence", "set", "--activity", "waiting", "--task", exactTask, "--target", url],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir },
      );
      expect(code).toBe(0);
      expect(requests).toEqual([
        { method: "POST", url: "/Presence", body: { activity: "waiting", currentTask: exactTask } },
      ]);
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("refuses a 121-character waiting task before sending any request", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    let requests = 0;
    const { server, url } = await startMockServer((req, body, res) => {
      requests++;
      jsonRes(res, 200, { ok: true });
    });

    try {
      const { stderr, code } = await runCli(
        ["presence", "set", "--activity", "waiting", "--task", "x".repeat(121)],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );
      expect(code).toBe(1);
      expect(stderr).toContain("120 character limit");
      expect(requests).toBe(0);
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("refuses an unknown activity before sending any request", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);
    let requests = 0;
    const { server, url } = await startMockServer((req, body, res) => {
      requests++;
      jsonRes(res, 200, { ok: true });
    });

    try {
      const { stderr, code } = await runCli(
        ["presence", "set", "--activity", "sleeping", "--task", "napping"],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );
      expect(code).toBe(1);
      expect(stderr).toContain("invalid activity");
      expect(requests).toBe(0);
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("posts to /Presence with correct activity and task", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { server, url } = await startMockServer((req, body, res) => {
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/Presence");

      const parsed = JSON.parse(body);
      expect(parsed.activity).toBe("reviewing");
      expect(parsed.currentTask).toBe("code review on PR #123");
      expect(parsed.agentId).toBeUndefined(); // we don't send agentId in body

      jsonRes(res, 200, { ok: true, agentId, presenceStatus: "active" });
    });

    try {
      const { stdout, code } = await runCli(
        ["presence", "set", "--activity", "reviewing", "--task", "code review on PR #123"],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );

      expect(code).toBe(0);
      expect(stdout).toContain("Presence updated");
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("posts activity-only (no task)", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { server, url } = await startMockServer((req, body, res) => {
      const parsed = JSON.parse(body);
      expect(parsed.activity).toBe("idle");
      expect(parsed.currentTask).toBeUndefined();

      jsonRes(res, 200, { ok: true, agentId, presenceStatus: "active" });
    });

    try {
      const { stdout, code } = await runCli(
        ["presence", "set", "--activity", "idle"],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );

      expect(code).toBe(0);
      expect(stdout).toContain("Presence updated");
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("sends Ed25519 Authorization header", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { server, url } = await startMockServer((req, _body, res) => {
      const authHeader = req.headers["authorization"];
      expect(authHeader).toBeDefined();
      expect(typeof authHeader).toBe("string");
      expect(authHeader).toMatch(/^TPS-Ed25519\s+/);

      // The auth header should contain the agentId
      const parts = (authHeader as string).split(" ")[1].split(":");
      expect(parts[0]).toBe(agentId);

      jsonRes(res, 200, { ok: true, agentId, presenceStatus: "active" });
    });

    try {
      const { code } = await runCli(
        ["presence", "set", "--activity", "planning", "--task", "architecture review"],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );

      expect(code).toBe(0);
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("exits with error on server 5xx", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { server, url } = await startMockServer((_req, _body, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    });

    try {
      const { stderr, code } = await runCli(
        ["presence", "set", "--activity", "coding", "--task", "test"],
        { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
      );

      expect(code).toBe(1);
      expect(stderr).toContain("POST /Presence failed");
    } finally {
      await stopServer(server);
    }
  }, 60_000);

  it("rejects missing agent ID", async () => {
    const { stderr, code } = await runCli(
      ["presence", "set", "--activity", "coding"],
      { FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("agent ID required");
  }, 60_000);

  it("rejects missing private key", async () => {
    const agentId = "no-key-agent";

    const { stderr, code } = await runCli(
      ["presence", "set", "--activity", "coding"],
      { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: "http://127.0.0.1:99999" },
    );

    expect(code).toBe(1);
    expect(stderr).toContain("private key not found");
  }, 60_000);

  it("supports all valid activity values", async () => {
    const agentId = "test-agent-presence";
    writeAgentKey(keysDir, agentId);

    const { server, url } = await startMockServer((req, body, res) => {
      const parsed = JSON.parse(body);
      jsonRes(res, 200, { ok: true, agentId, activity: parsed.activity, presenceStatus: "active" });
    });

    try {
      for (const activity of ["coding", "reviewing", "planning", "debugging", "idle"]) {
        const { code, stdout } = await runCli(
          ["presence", "set", "--activity", activity],
          { FLAIR_AGENT_ID: agentId, FLAIR_KEY_DIR: keysDir, FLAIR_URL: url },
        );
        expect(code).toBe(0);
        expect(stdout).toContain(`activity=${activity}`);
      }
    } finally {
      await stopServer(server);
    }
  }, 60_000);
});
