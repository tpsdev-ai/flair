// cli-typed-port-3672.test.ts — flair#3672.
//
// Check request destinations under competing address settings. Pair also checks the identity labels. typedPort and init run in-process.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childOverranDeadline } from "../helpers/child-deadline.js";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { harperShapedFronts, startHarperShapedInstance, type HarperShapedInstance } from "../helpers/harper-shaped-instance.ts";
import { installFakeServiceManager, type FakeServiceManager } from "../helpers/fake-launchctl.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { Command } from "commander";
import { bindCli as bindInitCli, register as registerInit } from "../../src/commands/init.ts";
import { typedPort } from "../../src/lib/typed-port.js";

const CHILD_DEADLINE_MS = 20_000;
const fronts = harperShapedFronts();
// `federation sync status` asks the service manager whether the driver is
// loaded; the lane's tripwire refuses a call that misses a fake, so give the
// child the shared fake first on PATH. Made per test: the helper's scratch
// directory is swept after each test.
let serviceManager: FakeServiceManager;
beforeEach(() => {
  serviceManager = installFakeServiceManager("flair-3672-service-manager-");
});
/** Harper-shaped instances with the ports a case names; `fronts.stopAll()` does not own these. */
const customInstances: HarperShapedInstance[] = [];
/** Stubs a helper started; closed after each case. */
const helperStubs: Stub[] = [];
afterEach(async () => {
  await fronts.stopAll();
  while (customInstances.length > 0) await customInstances.pop()!.stop();
  while (helperStubs.length > 0) await helperStubs.pop()!.close();
});

interface Stub {
  server: Server;
  url: string;
  seen: Array<{ method: string; path: string }>;
  close: () => Promise<void>;
}

/** A per-request answer: an HTTP status and body, or undefined for the stub's default. */
type Answer = (request: { method: string; path: string; json: unknown }) => { status?: number; body?: unknown } | undefined;

/** `host` is the URL form of the listen address (`127.0.0.2`, `[::1]`). */
function startStub(status = 200, body: unknown = { ok: true }, answer?: Answer, host = "127.0.0.1"): Promise<Stub> {
  const seen: Array<{ method: string; path: string }> = [];
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", path: req.url ?? "" });
        let json: unknown;
        try { json = JSON.parse(raw); } catch { json = undefined; }
        const reply = answer?.({ method: req.method ?? "", path: req.url ?? "", json });
        res.writeHead(reply?.status ?? status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply?.body ?? body));
      });
    });
    server.once("error", reject);
    const listenHost = host.startsWith("[") ? host.slice(1, -1) : host;
    server.listen(0, listenHost, () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        url: `http://${host}:${port}`,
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

/** Temporary HOME and key directory for a CLI case. */
function scratchHome(): { home: string; keys: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "flair-3672-home-"));
  const keys = join(home, "keys");
  mkdirSync(keys, { recursive: true });
  return { home, keys, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** A scratch home whose `~/.flair/config.yaml` records `port`, with a cached answer to the version check. */
function scratchHomeWithPort(port: number): ReturnType<typeof scratchHome> {
  const scratch = scratchHome();
  const dir = join(scratch.home, ".flair");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.yaml"), `# Flair configuration\nport: ${port}\n`);
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf-8"));
  writeFileSync(join(dir, ".version-check-cache.json"), JSON.stringify({ latest: String(pkg.version), checkedAt: Date.now() }));
  return scratch;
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
    "HDB_ADMIN_PASSWORD",
  ]) {
    delete env[key];
  }
  env.HOME = home;
  env.FLAIR_KEY_DIR = keys;
  env.PATH = `${serviceManager.pathEntry}:${env.PATH ?? ""}`;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** Write a fixed signing seed for the fixture agent. */
function writeAgentKey(keysDir: string, agentId: string): void {
  writeFileSync(join(keysDir, `${agentId}.key`), Buffer.alloc(32, 7), { mode: 0o600 });
}

beforeAll(() => {
  ensureCliBuild();
}, 120_000);

describe("flair#3672 — CLI address selection with --port", () => {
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

  /** One instance: an HTTP front and an ops front, each relaying to a stub that records what it received. */
  async function instance(body: unknown = { results: [], peers: [], id: "instance-a" }) {
    const http = await startStub(200, body);
    const ops = await startStub(200, body);
    helperStubs.push(http, ops);
    const front = await fronts.pair(http.url, ops.url);
    return { http, ops, url: front.url, httpPort: portOf(front.url) };
  }

  /** An instance whose ops port is not `httpPort - 1`, both listened on by one process. */
  async function instanceWithDistinctOps(body: unknown = { results: [], peers: [], id: "instance-a" }, answer?: Answer) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const http = await startStub(200, body, answer);
      const ops = await startStub(200, body);
      const started = await startHarperShapedInstance(tempDir("flair-3672-inst-"), {}, http.url, ops.url);
      if (started.opsPort !== started.httpPort - 1) {
        customInstances.push(started);
        helperStubs.push(http, ops);
        return { http, ops, url: `http://127.0.0.1:${started.httpPort}`, httpPort: started.httpPort, opsPort: started.opsPort };
      }
      await started.stop();
      await http.close();
      await ops.close();
    }
    throw new Error("no ephemeral port pair with an ops port other than http - 1 in 10 attempts");
  }

  const federationCases: Array<{ name: string; args: string[] }> = [
    { name: "federation prune", args: ["federation", "prune"] },
    { name: "federation reachability", args: ["federation", "reachability"] },
    { name: "federation sync status", args: ["federation", "sync", "status"] },
    { name: "federation sync", args: ["federation", "sync"] },
    { name: "federation verify", args: ["federation", "verify", "--agent", "agent-a", "--wait", "0"] },
  ];
  for (const c of federationCases) {
    it(`${c.name} sends a request to the --port instance and none to the FLAIR_URL instance`, async () => {
      const first = await instance();
      const second = await instance();
      const scratch = scratchHome();
      try {
        const { stderr } = await runCli(
          [...c.args, "--port", String(second.httpPort)],
          baseEnv(scratch.home, scratch.keys, { FLAIR_URL: first.url }),
          `${c.name} with --port over FLAIR_URL`,
        );
        expect(stderr).not.toContain("unproven_local_instance");
        expect(first.http.seen).toEqual([]);
        expect(first.ops.seen).toEqual([]);
        expect(second.http.seen.length + second.ops.seen.length).toBeGreaterThan(0);
        serviceManager.assertClear();
      } finally {
        scratch.cleanup();
      }
    }, 60_000);
  }

  it("federation prune with FLAIR_TARGET names the --port instance", async () => {
    const first = await instance();
    const second = await instance();
    const scratch = scratchHome();
    try {
      const { stderr } = await runCli(
        ["federation", "prune", "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
        "federation prune with --port over FLAIR_TARGET",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
      expect(second.http.seen.length).toBeGreaterThan(0);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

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

  it("search prefers --target over --port", async () => {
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

  it("federation instance list --port reads the second instance's operations port, not the config's", async () => {
    const first = await instance();
    const second = await instance({ results: [], id: "instance-b" });
    const scratch = scratchHome();
    try {
      mkdirSync(join(scratch.home, ".flair"), { recursive: true });
      writeFileSync(join(scratch.home, ".flair", "config.yaml"), `# Flair configuration\nport: ${first.httpPort}\nopsPort: ${first.httpPort - 1}\n`);
      const { stderr } = await runCli(
        ["federation", "instance", "list", "--admin-pass", "fixture-admin", "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, {}),
        "instance list with config from another instance",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
      expect(second.ops.seen.length).toBeGreaterThan(0);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("federation instance list --port uses the ops port recorded with that http port", async () => {
    const second = await instanceWithDistinctOps({ results: [], id: "instance-b" });
    const scratch = scratchHome();
    try {
      mkdirSync(join(scratch.home, ".flair"), { recursive: true });
      writeFileSync(join(scratch.home, ".flair", "config.yaml"), `# Flair configuration\nport: ${second.httpPort}\nopsPort: ${second.opsPort}\n`);
      const { stderr } = await runCli(
        ["federation", "instance", "list", "--admin-pass", "fixture-admin", "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, {}),
        "instance list with a recorded ops port",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(second.ops.seen.length).toBeGreaterThan(0);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("federation instance list reaches the distinct ops port with each of the four ops settings", async () => {
    const second = await instanceWithDistinctOps({ results: [], id: "instance-b" });
    const opsUrl = `http://127.0.0.1:${second.opsPort}`;
    const rows: Array<{ name: string; args: string[]; env: Record<string, string> }> = [
      { name: "--ops-port", args: ["--ops-port", String(second.opsPort)], env: {} },
      { name: "FLAIR_OPS_PORT", args: [], env: { FLAIR_OPS_PORT: String(second.opsPort) } },
      { name: "--ops-target", args: ["--ops-target", opsUrl], env: {} },
      { name: "FLAIR_OPS_TARGET", args: [], env: { FLAIR_OPS_TARGET: opsUrl } },
    ];
    for (const row of rows) {
      const scratch = scratchHome();
      try {
        const before = second.ops.seen.length;
        const { stderr } = await runCli(
          ["federation", "instance", "list", "--admin-pass", "fixture-admin", "--port", String(second.httpPort), ...row.args],
          baseEnv(scratch.home, scratch.keys, row.env),
          `instance list with --port and ${row.name}`,
        );
        expect(stderr).not.toContain("unproven_local_instance");
        expect(second.ops.seen.length).toBeGreaterThan(before);
      } finally {
        scratch.cleanup();
      }
    }
  }, 60_000);

  it("search prefers --url over --port", async () => {
    const first = await instance();
    const second = await instance();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a", "--url", first.url, "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, {}),
        "search with --url and --port",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.http.seen.length).toBe(1);
      expect(second.http.seen).toEqual([]);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("--port abc with FLAIR_URL set leaves the read on FLAIR_URL", async () => {
    const first = await instance();
    const second = await instance();
    const scratch = scratchHome();
    try {
      const { code, stderr } = await runCli(
        ["search", "coffee", "--agent", "agent-a", "--port", "abc"],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: first.url }),
        "search with --port abc",
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(first.http.seen.length).toBe(1);
      expect(second.http.seen).toEqual([]);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("with --port abc, prune and instance list send requests to the FLAIR_TARGET instance", async () => {
    const first = await instance();
    const rows: Array<{ name: string; args: string[]; listener: "http" | "ops" }> = [
      { name: "federation prune", args: ["federation", "prune"], listener: "http" },
      { name: "federation instance list", args: ["federation", "instance", "list", "--admin-pass", "fixture-admin"], listener: "ops" },
    ];
    for (const row of rows) {
      const scratch = scratchHome();
      try {
        const httpBefore = first.http.seen.length;
        const opsBefore = first.ops.seen.length;
        const { stderr } = await runCli(
          [...row.args, "--port", "abc"],
          baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
          `${row.name} with --port abc over FLAIR_TARGET`,
        );
        expect(stderr).not.toContain("unproven_local_instance");
        if (row.listener === "http") expect(first.http.seen.length).toBeGreaterThan(httpBefore);
        else expect(first.ops.seen.length).toBeGreaterThan(opsBefore);
      } finally {
        scratch.cleanup();
      }
    }
  }, 60_000);

  it("federation instance list --target with --port reads the --target instance", async () => {
    const first = await instance();
    const second = await instance({ results: [], id: "instance-b" });
    const scratch = scratchHome();
    try {
      const { stderr } = await runCli(
        ["federation", "instance", "list", "--admin-pass", "fixture-admin", "--target", first.url, "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, {}),
        "instance list with --target and --port",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(first.ops.seen.length).toBeGreaterThan(0);
      expect(second.ops.seen).toEqual([]);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("federation instance list reads FLAIR_TARGET's operations port when no --port is typed", async () => {
    const first = await instance();
    const second = await instance({ results: [], id: "instance-b" });
    const scratch = scratchHome();
    try {
      const { stderr } = await runCli(
        ["federation", "instance", "list", "--admin-pass", "fixture-admin"],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
        "instance list with FLAIR_TARGET only",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(first.ops.seen.length).toBeGreaterThan(0);
      expect(second.ops.seen).toEqual([]);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("flair import with --port and --ops-port sends nothing to the FLAIR_TARGET instance", async () => {
    const first = await instance();
    // The duplicate-agent response triggers the stored-agent lookup through ops.
    const second = await instanceWithDistinctOps({ results: [], id: "instance-b" }, ({ path, json }) => {
      if (path !== "/AgentAdminMutation") return undefined;
      const command = json as { op?: string; for?: string; id?: string } | undefined;
      if (command?.op === "prepare") {
        return { body: { op: "prepare", for: command.for, id: command.id, protocol: 1, mode: "ordinary", version: null } };
      }
      if (command?.op === "insertAgent") return { status: 409, body: { error: "agent_already_exists" } };
      return undefined;
    });
    const scratch = scratchHome();
    try {
      const exportPath = join(scratch.home, "export.json");
      writeFileSync(exportPath, JSON.stringify({ type: "agent-export", agent: { id: "imported-a" }, souls: [], memories: [] }));
      const { stderr } = await runCli(
        ["import", exportPath, "--admin-pass", "fixture-admin", "--keys-dir", join(scratch.home, "import-keys"), "--port", String(second.httpPort), "--ops-port", String(second.opsPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
        "import with --port and --ops-port over FLAIR_TARGET",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
      expect(second.http.seen.length).toBeGreaterThan(0);
      expect(second.ops.seen.length).toBeGreaterThan(0);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("federation pair prints Local with --port and a conflicting FLAIR_TARGET", async () => {
    const second = await instance({ results: [], peers: [], id: "instance-b" });
    const hub = await startStub();
    const hubUrl = hub.url;
    await hub.close();
    const scratch = scratchHome();
    try {
      const { stdout } = await runCli(
        ["federation", "pair", hubUrl, "--admin-pass", "fixture-admin", "--port", String(second.httpPort)],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: "http://192.0.2.1:19926" }),
        "federation pair with --port over FLAIR_TARGET",
      );
      expect(stdout).toContain("Local instance:");
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("federation pair labels a 0.0.0.0 identity URL Remote on success and REMOTE on AccessViolation", async () => {
    const answers = [
      { status: 200, body: { id: "instance-a", role: "spoke" }, says: "Remote instance: instance-a" },
      { status: 403, body: { type: "error:AccessViolation" }, says: "cannot read REMOTE instance identity" },
    ];
    for (const { status, body, says } of answers) {
      const other = await startStub(status, body);
      const scratch = scratchHome();
      writeAgentKey(scratch.keys, "agent-a");
      try {
        const { stdout, stderr } = await runCli(
          ["federation", "pair", "http://127.0.0.1:1"],
          baseEnv(scratch.home, scratch.keys, { FLAIR_URL: `http://0.0.0.0:${portOf(other.url)}`, FLAIR_AGENT_ID: "agent-a" }),
          `federation pair with a FLAIR_URL that is not a local name, answered ${status}`,
        );
        expect(status === 200 ? stdout : stderr).toContain(says);
      } finally {
        scratch.cleanup();
        await other.close();
      }
    }
  }, 60_000);

  it("federation pair labels a 127.0.0.2 or [::1] identity URL Local on success and LOCAL on AccessViolation", async () => {
    const rows: Array<{ host: string; status: number; body: unknown; stream: "stdout" | "stderr"; says: string }> = [
      { host: "127.0.0.2", status: 200, body: { id: "instance-a", role: "spoke" }, stream: "stdout", says: "Local instance: instance-a" },
      { host: "127.0.0.2", status: 403, body: { type: "error:AccessViolation" }, stream: "stderr", says: "cannot read LOCAL instance identity" },
      { host: "[::1]", status: 200, body: { id: "instance-a", role: "spoke" }, stream: "stdout", says: "Local instance: instance-a" },
      { host: "[::1]", status: 403, body: { type: "error:AccessViolation" }, stream: "stderr", says: "cannot read LOCAL instance identity" },
    ];
    // The errors for an address that this machine does not have. Bun gives EADDRINUSE for one on macOS;
    // the stub asks for port 0, so that is no port in use.
    const unavailable = ["EADDRNOTAVAIL", "EAFNOSUPPORT", "EADDRINUSE"];
    const asserted = new Set<string>();
    for (const row of rows) {
      let other: Stub;
      try {
        other = await startStub(row.status, row.body, undefined, row.host);
      } catch (err: unknown) {
        const code = (err as { code?: string }).code ?? "no code";
        if (!unavailable.includes(code)) throw err;
        console.log(`skipping the ${row.host} ${row.status} row: this machine cannot listen on that address (${code})`);
        continue;
      }
      const scratch = scratchHome();
      writeAgentKey(scratch.keys, "agent-a");
      try {
        const { stdout, stderr } = await runCli(
          ["federation", "pair", "http://127.0.0.1:1"],
          baseEnv(scratch.home, scratch.keys, { FLAIR_URL: other.url, FLAIR_AGENT_ID: "agent-a" }),
          `federation pair with a ${row.host} FLAIR_URL answered ${row.status}`,
        );
        expect(row.stream === "stdout" ? stdout : stderr).toContain(row.says);
        asserted.add(`${row.host} ${row.status}`);
      } finally {
        scratch.cleanup();
        await other.close();
      }
    }
    if (process.env.CI) {
      const complete = ["127.0.0.2", "[::1]"].filter((host) => asserted.has(`${host} 200`) && asserted.has(`${host} 403`));
      expect(complete, "CI has to run both rows of at least one of the two hosts").not.toEqual([]);
    }
  }, 60_000);

  it("federation pair --port reads the --port instance identity and names it LOCAL on AccessViolation", async () => {
    const first = await instance();
    const second = await startStub(403, { type: "error:AccessViolation" });
    const hub = await startStub();
    const scratch = scratchHome();
    writeAgentKey(scratch.keys, "agent-a");
    try {
      const { code, stderr } = await runCli(
        ["federation", "pair", hub.url, "--token", "fixture-token", "--port", String(portOf(second.url))],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url, FLAIR_AGENT_ID: "agent-a" }),
        "federation pair with --port over FLAIR_TARGET answered 403",
      );
      expect(code).toBe(1);
      expect(stderr).toContain("cannot read LOCAL instance identity");
      expect(stderr).toContain(second.url);
      expect(second.seen).toContainEqual({ method: "GET", path: "/FederationInstance" });
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
      expect(hub.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await second.close();
      await hub.close();
    }
  }, 60_000);

  it("bootstrap --port sends its context request to the --port instance, not the FLAIR_URL one", async () => {
    const first = await instance();
    const second = await startStub(200, { context: "fixture" });
    const scratch = scratchHome();
    try {
      writeAgentKey(scratch.keys, "agent-a");
      const { code } = await runCli(
        ["bootstrap", "--agent", "agent-a", "--port", String(portOf(second.url))],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: first.url }),
        "bootstrap with --port over FLAIR_URL",
      );
      expect(code).toBe(0);
      expect(second.seen).toContainEqual({ method: "POST", path: "/BootstrapMemories" });
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await second.close();
    }
  }, 60_000);

  it("keys prune --port reads the agent registration from the --port instance, not the FLAIR_URL one", async () => {
    const first = await instance();
    const second = await startStub(200, { id: "agent-a" });
    const scratch = scratchHome();
    try {
      writeAgentKey(scratch.keys, "agent-a");
      const { stderr } = await runCli(
        ["keys", "prune", "--port", String(portOf(second.url))],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: first.url }),
        "keys prune with --port over FLAIR_URL",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(second.seen).toContainEqual({ method: "GET", path: "/Agent/agent-a" });
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await second.close();
    }
  }, 60_000);

  it("federation sync --port reads peers and instance from the --port instance and searches its operations listener", async () => {
    const first = await instance();
    const opsBodies: unknown[] = [];
    const http = await startStub(200, { id: "instance-b" }, ({ path }) => {
      if (path === "/FederationPeers") {
        return { body: { peers: [{ id: "hub-b", role: "hub", status: "paired", endpoint: "http://127.0.0.1:1" }] } };
      }
      if (path === "/FederationInstance") return { body: { id: "instance-b", role: "spoke" } };
      return undefined;
    });
    const ops = await startStub(200, [], ({ json }) => {
      opsBodies.push(json);
      return undefined;
    });
    const second = await fronts.pair(http.url, ops.url);
    const scratch = scratchHome();
    try {
      const { stderr } = await runCli(
        ["federation", "sync", "--admin-pass", "fixture-admin", "--port", String(portOf(second.url))],
        baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }),
        "federation sync with --port over FLAIR_TARGET",
      );
      expect(stderr).not.toContain("unproven_local_instance");
      expect(http.seen).toContainEqual({ method: "GET", path: "/FederationPeers" });
      expect(http.seen).toContainEqual({ method: "GET", path: "/FederationInstance" });
      const searches = opsBodies.filter((b) => (b as { operation?: string } | undefined)?.operation === "search_by_conditions");
      expect(searches.length).toBeGreaterThan(0);
      expect(ops.seen.filter((s) => s.method === "POST").length).toBeGreaterThan(0);
      expect(first.http.seen).toEqual([]);
      expect(first.ops.seen).toEqual([]);
    } finally {
      scratch.cleanup();
      await http.close();
      await ops.close();
    }
  }, 60_000);

  it("import sends its HTTP request to --url over --port and to --port over FLAIR_URL", async () => {
    const first = await instance();
    const second = await instance({ results: [], id: "instance-b" });
    const rows = [
      { args: ["--url", first.url, "--port", String(second.httpPort)], env: {}, reached: first, other: second },
      { args: ["--port", String(second.httpPort)], env: { FLAIR_URL: first.url }, reached: second, other: first },
    ];
    for (const { args, env, reached, other } of rows) {
      const scratch = scratchHome();
      try {
        const reachedBefore = reached.http.seen.length;
        const otherBefore = [other.http.seen.length, other.ops.seen.length];
        const exportPath = join(scratch.home, "export.json");
        writeFileSync(exportPath, JSON.stringify({ type: "agent-export", agent: { id: "imported-a" }, souls: [], memories: [] }));
        await runCli(
          ["import", exportPath, "--admin-pass", "fixture-admin", "--keys-dir", join(scratch.home, "import-keys"), ...args],
          baseEnv(scratch.home, scratch.keys, env),
          `import with ${args[0]}`,
        );
        expect(reached.http.seen.length).toBeGreaterThan(reachedBefore);
        expect([other.http.seen.length, other.ops.seen.length]).toEqual(otherBefore);
      } finally {
        scratch.cleanup();
      }
    }
  }, 60_000);

  // A: `status --port` and its siblings answer for the port that was typed,
  // never the address a variable names.
  const typedPortReads: Array<{ name: string; args: string[]; printsUrl: boolean }> = [
    { name: "status", args: ["status"], printsUrl: true },
    { name: "status rem", args: ["status", "rem"], printsUrl: false },
    { name: "status deep", args: ["status", "deep"], printsUrl: true },
    { name: "quality", args: ["quality"], printsUrl: true },
  ];
  for (const c of typedPortReads) {
    for (const variable of ["FLAIR_TARGET", "FLAIR_URL"] as const) {
      it(`${c.name} --port reads the --port instance and sends nothing to the ${variable} one`, async () => {
        const first = await instance();
        const second = await instance();
        const scratch = scratchHome();
        try {
          const { stdout, code } = await runCli(
            [...c.args, "--port", String(second.httpPort)],
            baseEnv(scratch.home, scratch.keys, { [variable]: first.url }),
            `${c.name} with --port over ${variable}`,
          );
          expect(code).toBe(0);
          expect(first.http.seen).toEqual([]);
          expect(first.ops.seen).toEqual([]);
          expect(second.http.seen.some((r) => r.method === "GET" && r.path === "/Health")).toBe(true);
          if (c.printsUrl) expect(stdout).toContain(`http://127.0.0.1:${second.httpPort}`);
        } finally {
          scratch.cleanup();
        }
      }, 60_000);
    }
  }

  // B: a typed --port with nothing behind it is not replaced by the port in
  // ~/.flair/config.yaml.
  it("status --port on a dead port does not report the configured instance in its place", async () => {
    const configured = await instance();
    const dead = await startStub(200, {});
    const deadPort = portOf(dead.url);
    await dead.close();
    const scratch = scratchHomeWithPort(configured.httpPort);
    try {
      const env = baseEnv(scratch.home, scratch.keys, {});
      const human = await runCli(["status", "--port", String(deadPort)], env, "status on a dead typed port");
      expect(human.code).toBe(1);
      expect(human.stdout).not.toContain("running");
      expect(human.stdout).toContain(`URL:  http://127.0.0.1:${deadPort}`);

      const json = await runCli(["status", "--port", String(deadPort), "--json"], env, "status --json on a dead typed port");
      expect(json.code).toBe(1);
      const out = JSON.parse(json.stdout);
      expect(out.healthy).toBe(false);
      expect(out.url).toBe(`http://127.0.0.1:${deadPort}`);
      expect(json.stdout).not.toContain(`"url": "http://127.0.0.1:${configured.httpPort}"`);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("status without --port counts an empty FLAIR_URL as not set", async () => {
    const configured = await instance();
    const scratch = scratchHomeWithPort(configured.httpPort);
    try {
      const { stdout, code } = await runCli(
        ["status"],
        baseEnv(scratch.home, scratch.keys, { FLAIR_URL: "" }),
        "status with an empty FLAIR_URL",
      );
      expect(code).toBe(0);
      expect(stdout).toContain(`http://127.0.0.1:${configured.httpPort}`);
      expect(configured.http.seen.some((r) => r.method === "GET" && r.path === "/Health")).toBe(true);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  // D: FLAIR_TARGET no longer makes `queriesThisMachine` false when --port was typed.
  it("status --port --json reports the same install tree with and without FLAIR_TARGET", async () => {
    const first = await instance();
    const second = await instance();
    const scratch = scratchHome();
    try {
      const args = ["status", "--port", String(second.httpPort), "--json"];
      const plain = await runCli(args, baseEnv(scratch.home, scratch.keys, {}), "status --json without FLAIR_TARGET");
      const targeted = await runCli(args, baseEnv(scratch.home, scratch.keys, { FLAIR_TARGET: first.url }), "status --json with FLAIR_TARGET");
      expect(plain.code).toBe(0);
      expect(targeted.code).toBe(0);
      const a = JSON.parse(plain.stdout);
      const b = JSON.parse(targeted.stdout);
      expect(b.installTree).toEqual(a.installTree);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);

  it("typedPort: a positive number as text or number; null for the absent, empty, zero, negative and non-numeric values listed", () => {
    const rows: Array<[unknown, number | null]> = [
      [undefined, null],
      [null, null],
      ["", null],
      ["abc", null],
      ["0", null],
      ["-1", null],
      ["29926", 29926],
      [29926, 29926],
    ];
    for (const [port, expected] of rows) {
      expect([port, typedPort({ port } as never)]).toEqual([port, expected]);
    }
  });

  it("init passes only the target option to resolveTarget when --port is supplied", async () => {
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
