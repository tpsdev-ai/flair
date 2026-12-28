// cli-typed-port-3672.test.ts — flair#3672.
//
// A `--port` typed on the command line names the instance on this host, so it
// outranks FLAIR_TARGET and FLAIR_URL: one command must not read one instance
// and write to another. `--target` and `--url` still win over `--port`.
//
// Every case drives the built CLI against two Harper-shaped listeners, each
// relaying to its own stub that records what it received, so "which listener
// got the request" is a count, not an inference.

import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childOverranDeadline } from "../helpers/child-deadline.js";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { Command } from "commander";
import { bindCli as bindInitCli, register as registerInit } from "../../src/commands/init.ts";

const CHILD_DEADLINE_MS = 20_000;
const fronts = harperShapedFronts();
afterEach(() => fronts.stopAll());

interface Stub {
  server: Server;
  url: string;
  seen: Array<{ method: string; path: string }>;
  close: () => Promise<void>;
}

function startStub(status = 200, body: unknown = { ok: true }): Promise<Stub> {
  const seen: Array<{ method: string; path: string }> = [];
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", path: req.url ?? "" });
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

/** The port a front's base URL names. */
function portOf(url: string): number {
  return Number(new URL(url).port);
}

function runCli(
  args: string[],
  env: Record<string, string | undefined>,
  leg: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const cliPath = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(nodeBin({ env }), [cliPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000, // literal so the spawn-budget gate reads a child deadline
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", leg, CHILD_DEADLINE_MS, { status: code, signal, stdout, stderr, elapsedMs: Date.now() - startedAt })));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

/** A temporary HOME and key dir for one case; no real ~/.flair is read. */
function scratchHome(): { home: string; keys: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "flair-3672-home-"));
  const keys = join(home, "keys");
  mkdirSync(keys, { recursive: true });
  return { home, keys, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function baseEnv(home: string, keys: string, extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const key of [
    "FLAIR_URL",
    "FLAIR_TARGET",
    "FLAIR_OPS_TARGET",
    "FLAIR_OPS_PORT",
    "FLAIR_ADMIN_PASS",
    "FLAIR_ADMIN_USER",
    "FLAIR_AGENT_ID",
    "FLAIR_TOKEN",
  ]) {
    delete env[key];
  }
  env.HOME = home;
  env.FLAIR_KEY_DIR = keys;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** A signing key so a write can authenticate. Value is a fixture, not a real key. */
function writeAgentKey(keysDir: string, agentId: string): void {
  writeFileSync(join(keysDir, `${agentId}.key`), Buffer.alloc(32, 7), { mode: 0o600 });
}

beforeAll(() => {
  ensureCliBuild();
}, 120_000);

describe("flair#3672: a typed --port outranks FLAIR_URL and FLAIR_TARGET", () => {
  async function twoInstances(): Promise<{ first: Stub; second: Stub; firstUrl: string; secondPort: number; stop: () => Promise<void> }> {
    const first = await startStub(200, { results: [] });
    const second = await startStub(200, { results: [] });
    const firstUrl = await fronts.front(first.url);
    const secondUrl = await fronts.front(second.url);
    return {
      first,
      second,
      firstUrl,
      secondPort: portOf(secondUrl),
      stop: async () => {
        await first.close();
        await second.close();
      },
    };
  }

  it("a read names the --port instance, not the FLAIR_URL one", async () => {
    const { first, second, firstUrl, secondPort, stop } = await twoInstances();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a", "--port", String(secondPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: firstUrl }),
        "search with --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.seen).toEqual([]);
      expect(second.seen.length).toBe(1);
      expect(second.seen[0].path).toBe("/SemanticSearch");
    } finally {
      scratch.cleanup();
      await stop();
    }
  }, 60_000);

  it("a write names the --port instance, not the FLAIR_URL one", async () => {
    const { first, second, firstUrl, secondPort, stop } = await twoInstances();
    const scratch = scratchHome();
    try {
      writeAgentKey(scratch.keys, "agent-a");
      const { code, stderr } = await runCli(
        ["memory", "basement", "memory-1", "--agent", "agent-a", "--port", String(secondPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: firstUrl }),
        "memory basement with --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.seen).toEqual([]);
      expect(second.seen.length).toBe(1);
      expect(second.seen[0].path).toBe("/MemoryArchive");
    } finally {
      scratch.cleanup();
      await stop();
    }
  }, 60_000);

  it("the same read with FLAIR_TARGET set names the --port instance", async () => {
    const { first, second, firstUrl, secondPort, stop } = await twoInstances();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a", "--port", String(secondPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: firstUrl }),
        "search with --port over FLAIR_TARGET",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.seen).toEqual([]);
      expect(second.seen.length).toBe(1);
    } finally {
      scratch.cleanup();
      await stop();
    }
  }, 60_000);

  it("without --port the FLAIR_URL instance still gets the read", async () => {
    const { first, second, firstUrl, stop } = await twoInstances();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a"],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: firstUrl }),
        "search without --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.seen.length).toBe(1);
      expect(second.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await stop();
    }
  }, 60_000);

  it("--target still wins over --port", async () => {
    const { first, second, firstUrl, secondPort, stop } = await twoInstances();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a", "--target", firstUrl, "--port", String(secondPort)],
        baseEnv(scratch.home, scratch.keys, {}),
        "search with --target and --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.seen.length).toBe(1);
      expect(second.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await stop();
    }
  }, 60_000);

  it("a federation ops command sends nothing to the FLAIR_TARGET instance", async () => {
    const firstHttp = await startStub(200, { ok: true });
    const firstOps = await startStub(200, { ok: true });
    const secondHttp = await startStub(200, { ok: true });
    const secondOps = await startStub(200, []);
    const first = await fronts.pair(firstHttp.url, firstOps.url);
    const second = await fronts.pair(secondHttp.url, secondOps.url);
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["federation", "instance", "list", "--admin-pass", "fixture-admin", "--port", String(portOf(second.url))],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
        "federation instance list with --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(firstHttp.seen).toEqual([]);
      expect(firstOps.seen).toEqual([]);
      expect(secondOps.seen.length).toBeGreaterThan(0);
    } finally {
      scratch.cleanup();
      await firstHttp.close();
      await firstOps.close();
      await secondHttp.close();
      await secondOps.close();
    }
  }, 60_000);

  it("flair init hands resolveTarget no typed port, so FLAIR_TARGET still names a remote install", async () => {
    const savedTarget = process.env.FLAIR_TARGET;
    process.env.FLAIR_TARGET = "http://127.0.0.1:1";
    const handed: Array<Record<string, unknown>> = [];
    bindInitCli({
      resolveTarget: (opts: Record<string, unknown>) => {
        handed.push(opts);
        throw new Error("stop-init");
      },
      resolveOpsTarget: () => undefined,
    } as never);
    try {
      const program = new Command().exitOverride();
      registerInit(program);
      await expect(program.parseAsync(["init", "--port", "19926"], { from: "user" })).rejects.toThrow("stop-init");
      expect(handed.length).toBe(1);
      expect(Object.keys(handed[0])).toEqual(["target"]);
      expect(handed[0].target).toBeUndefined();
    } finally {
      if (savedTarget === undefined) delete process.env.FLAIR_TARGET;
      else process.env.FLAIR_TARGET = savedTarget;
    }
  });
});
