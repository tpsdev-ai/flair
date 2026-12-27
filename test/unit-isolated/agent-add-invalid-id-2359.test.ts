/**
 * agent-add-invalid-id-2359.test.ts — flair#2359.
 *
 * `flair agent add <id>` must refuse an id outside the ONE shared agent-ID rule
 * BEFORE writing any key file or touching the operations API. Before the fix the
 * command validated nothing: it generated a keypair (writing <id>.key and
 * <id>.pub into the keys dir) and then attempted an insert with whatever id the
 * caller passed.
 *
 * Isolated because it drives the process-global commander program.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { LISTENER_VISIBILITY_REMEDY } from "../../src/lib/listener-table.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { foreignLoopbackIo, simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { program } from "../../src/cli.js";

let tmpHome: string;
let keysDir: string;
const originalFetch = globalThis.fetch;
let restoreGuard: () => void;
const baseUrl = "http://127.0.0.1:21260";
const target = "http://127.0.0.1:21261";
let urls: string[];
let prepareStatus: number;
let mutationError: string | undefined;
let mutationStatus: number;
let recoveryAuth: string | null;
let ops: string[];
let table: Map<string, { id: string; name: string; publicKey: string }>;

beforeEach(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "flair-2359-add-"));
  keysDir = join(tmpHome, "keys");
  ops = [];
  table = new Map();
  restoreGuard = simulateProvableInstances();
  prepareStatus = 200;
  mutationError = undefined;
  mutationStatus = 503;
  recoveryAuth = null;
  urls = [];
  globalThis.fetch = (async (url, init) => {
    urls.push(String(url));
    const body = JSON.parse(String(init?.body));
    const { id, op, operation } = body;
    ops.push(operation ?? op);
    if (operation === "search_by_value" && body.table === "Agent") {
      const row = table.get(body.search_value);
      return Response.json(row ? [row] : []);
    }
    if (operation === "get_configuration") {
      return Response.json({ http: { port: 21261 }, operationsApi: { network: { port: 21260 } } });
    }
    if (op === "recheck") {
      recoveryAuth = new Headers(init?.headers).get("authorization");
      return Response.json({ op, stored: { id }, fence_cleared: false });
    }
    if (op === "prepare") {
      if (prepareStatus === 403) return Response.json({ error: "forbidden" }, { status: 403 });
      if (prepareStatus !== 200) return Response.json({ error: "invalid_agent_command" }, { status: prepareStatus });
      return Response.json({ ...body, protocol: 1, version: null, mode: "bootstrap" });
    }
    if (op !== "insertAgent") throw new Error("unexpected command");
    if (mutationError) return Response.json({ error: mutationError }, { status: mutationStatus });
    const now = new Date().toISOString();
    const stored = { id, name: id, displayName: id, kind: "agent", type: "agent", status: "active",
      admin: false, defaultTrustTier: "unverified", originatorInstanceId: null, createdAt: now, updatedAt: now,
      publicKey: body.publicKey };
    table.set(id, stored);
    return Response.json({ op, effect: "inserted", inserted_hashes: [id], skipped_hashes: [], stored });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  restoreGuard();
  setInstancePairOsReadsForTests(null);
  rmSync(tmpHome, { recursive: true, force: true });
});

async function agentAdd(id: string, flags = ["--target", target, "--ops-target", baseUrl], ambient = false): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  const previousCode = process.exitCode;
  process.exitCode = 0;
  let code = 0;
  try {
    await program.parseAsync([
      "node",
      "flair",
      "agent",
      "add",
      id,
      ...flags,
      ...(ambient ? [] : ["--admin-pass", "throwaway-admin-pass-not-a-secret"]),
      "--keys-dir",
      keysDir,
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    code ||= Number(process.exitCode);
    process.exitCode = previousCode;
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("flair#2359 — agent add refuses an id outside the shared rule before anything is written", () => {
  test("a dot in the id is refused with the named rule, no key files, no ops call", async () => {
    const result = await agentAdd("bad.id");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid agent id");
    expect(result.stderr).toContain("^[a-zA-Z0-9_-]{1,64}$");
    // Nothing reached the operations API, and no key material was written.
    expect(ops).toEqual([]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("an over-long id (65 chars) is refused before any write", async () => {
    const result = await agentAdd("a".repeat(65));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid agent id");
    expect(ops).toEqual([]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("operations override alone is refused before lookup", async () => {
    const result = await agentAdd("ops-alone", ["--ops-target", baseUrl]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--target or FLAIR_TARGET");
    expect(urls).toEqual([]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("FLAIR_TARGET supplies the served and derived operations origins", async () => {
    const saved = process.env.FLAIR_TARGET;
    process.env.FLAIR_TARGET = "hub.example";
    try {
      const result = await agentAdd("env-target", []);
      expect(result.code, result.stderr).toBe(0);
      expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
      expect(urls).toEqual(["https://hub.example:9925/", "https://hub.example/AgentAdminMutation", "https://hub.example/AgentAdminMutation"]);
    } finally {
      if (saved === undefined) delete process.env.FLAIR_TARGET;
      else process.env.FLAIR_TARGET = saved;
    }
  });

  test("explicit target and operations override take precedence over the environment", async () => {
    const saved = process.env.FLAIR_TARGET;
    const savedOps = process.env.FLAIR_OPS_TARGET;
    process.env.FLAIR_TARGET = "other.example";
    process.env.FLAIR_OPS_TARGET = "https://other.example:8765";
    try {
      const result = await agentAdd("explicit", ["--target", "https://hub.example", "--ops-target", "https://hub.example:8765"]);
      expect(result.code, result.stderr).toBe(0);
      expect(urls).toEqual(["https://hub.example:8765/", "https://hub.example/AgentAdminMutation", "https://hub.example/AgentAdminMutation"]);
    } finally {
      if (savedOps === undefined) delete process.env.FLAIR_OPS_TARGET;
      else process.env.FLAIR_OPS_TARGET = savedOps;
      if (saved === undefined) delete process.env.FLAIR_TARGET;
      else process.env.FLAIR_TARGET = saved;
    }
  });

  for (const flags of [["--target", "https://hub.example/space"], ["--target", "http://remote.example"], ["--target", "https://hub.example?marker"],
    ["--target", "https://hub.example", "--ops-target", "https://other.example"],
    ["--port", "21261", "--ops-port", "21261"]]) {
    test(`unsupported pair refuses before lookup: ${flags.join(" ")}`, async () => {
      const result = await agentAdd("bad-target", flags);
      expect(result.code).toBe(1);
      expect(result.stderr).not.toContain("marker");
      expect(urls).toEqual([]);
      expect(existsSync(keysDir)).toBe(false);
    });
  }

  test("a foreign listener receives no preflight or preparation", async () => {
    resetCommandInstanceGuards({ io: foreignLoopbackIo(), env: {} });
    const saved = process.env.FLAIR_ADMIN_PASS;
    process.env.FLAIR_ADMIN_PASS = "local-pass-2359";
    try {
      const result = await agentAdd("forwarded", ["--port", "21261", "--ops-port", "21260"], true);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(LISTENER_VISIBILITY_REMEDY);
      expect(urls).toEqual([]);
      expect(existsSync(keysDir)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.FLAIR_ADMIN_PASS;
      else process.env.FLAIR_ADMIN_PASS = saved;
    }
  });

  test("a refused preparation stops before key handling", async () => {
    prepareStatus = 403;
    const result = await agentAdd("denied");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("refused to prepare");
    expect(result.stderr).toContain("HTTP 403 forbidden");
    expect(result.stderr).not.toContain("recheck");
    expect(ops).toEqual(["search_by_value", "prepare"]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("a refused insert keeps the key and reports no write", async () => {
    mutationStatus = 409;
    mutationError = "agent_already_exists";
    const result = await agentAdd("conflict");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no row was written");
    expect(result.stderr).toContain("HTTP 409 agent_already_exists");
    expect(result.stderr).not.toContain("recheck");
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(existsSync(join(keysDir, "conflict.key"))).toBe(true);
  });

  test("a local recheck uses the printed port and administrator with the password file filled in", async () => {
    mutationError = "agent_busy";
    setInstancePairOsReadsForTests({
      listeners: () => ({ kind: "listeners", pids: [4242] }),
      birth: () => ({ kind: "birth", id: "pid-4242" }),
      commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
    });
    const result = await agentAdd("local", ["--port", "21261", "--ops-port", "21260", "--admin-user", "alice"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 503 agent_busy");
    expect(result.stderr).not.toContain("throwaway-admin-pass-not-a-secret");
    const hint = result.stderr.match(/env -u FLAIR_URL flair (principal recheck [^\n]+)/)?.[1];
    expect(hint).toBe("principal recheck --ops-port 21260 --admin-user alice --admin-pass-file '<path>' -- local");
    const passFile = join(tmpHome, "admin-pass");
    writeFileSync(passFile, "test-password\n", { mode: 0o600 });
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      await program.parseAsync(["node", "flair", ...hint!.replace("'<path>'", passFile).split(" ")]);
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = before;
    }
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent", "get_configuration", "recheck"]);
    expect(urls.slice(-2)).toEqual([baseUrl + "/", target + "/AgentAdminMutation"]);
    expect(recoveryAuth).toBe("Basic " + Buffer.from("alice:test-password").toString("base64"));
  });

  test("an unconfirmed remote write names the instance and keeps the key", async () => {
    mutationError = "write_outcome_unknown";
    const result = await agentAdd("unknown", ["--target", "https://hub.example:9002", "--admin-user", "hub admin"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 503 write_outcome_unknown");
    expect(result.stderr).toContain("recheck on the same worker: flair principal recheck --instance https://hub.example:9002 --admin-user 'hub admin' --admin-pass-file '<path>' -- unknown");
    expect(result.stderr).toContain("restarting the worker");
    expect(result.stderr).not.toContain("throwaway-admin-pass-not-a-secret");
    expect(result.stdout).not.toContain("registered");
    expect(existsSync(join(keysDir, "unknown.key"))).toBe(true);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
  });

  test("a typed invalid preparation requires upgrade before key handling", async () => {
    prepareStatus = 400;
    const result = await agentAdd("upgrade");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Upgrade the instance");
    expect(ops).toEqual(["search_by_value", "prepare"]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("a conforming id reaches insertAgent", async () => {
    const result = await agentAdd("good-id-2359");

    expect(result.code).toBe(0);
    expect(urls).toEqual([baseUrl + "/", target + "/AgentAdminMutation", target + "/AgentAdminMutation"]);
    expect(ops).toContain("insertAgent");
    expect(table.has("good-id-2359")).toBe(true);
    expect(readdirSync(keysDir).length).toBeGreaterThan(0);
  });
});
