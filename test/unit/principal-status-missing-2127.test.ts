/**
 * flair#2127 — `flair principal disable|enable|promote` must refuse a missing
 * principal by name, never report success, and never treat an unreadable
 * answer as absence.
 *
 * After flair#3489 slice 2a the local path sends one command to the served
 * HTTP port discovered from the proven ops/HTTP pair, so this file runs the
 * command in-process with an injected fetch and a simulated listener table
 * (the pattern test/unit/principal-disable-remote-2114.test.ts uses) instead of
 * spawning a CLI against a stub that no listener proof could accept.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";
import { bindCli, register } from "../../src/commands/principal.ts";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

const EXIT = "__principal_exit__";
const OPS_PORT = 21270;
const HTTP_PORT = 21271;
const POST_URL = `http://127.0.0.1:${HTTP_PORT}/AgentAdminMutation`;

interface Call { url: string; init: RequestInit; body: any }

async function runPrincipal(args: string[], answer: (call: Call) => Response) {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldExitCode = process.exitCode;
  const oldError = console.error;
  const oldLog = console.log;
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    process.exitCode = 0;
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(" ")); };
    console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) };
      calls.push(call);
      return answer(call);
    }) as typeof fetch;
    bindCli({ resolveOpsPort: () => OPS_PORT } as any);
    const cmd = new Command();
    register(cmd);
    let exitCode: number | null = null;
    try {
      await cmd.parseAsync(["principal", ...args], { from: "user" });
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      const match = err.message.match(/^__principal_exit__:(\d+)$/);
      exitCode = match ? Number(match[1]) : null;
    }
    return { exitCode: exitCode ?? (process.exitCode ? process.exitCode : null), stdout: logs.join("\n"), stderr: errors.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    process.exitCode = typeof oldExitCode === "number" ? oldExitCode : 0;
    console.error = oldError;
    console.log = oldLog;
  }
}

function pairAnswer(call: Call): Response {
  if (call.body.operation !== "get_configuration") throw new Error(`unexpected request ${call.url}`);
  return Response.json({
    http: { port: `127.0.0.1:${HTTP_PORT}` },
    operationsApi: { network: { port: OPS_PORT } },
  });
}

const statusArgs = (verb: string, id: string) => [verb, id, "--ops-port", String(OPS_PORT), "--admin-pass", "local-pass-2127"];
const promoteArgs = (id: string) => ["promote", id, "endorsed", "--ops-port", String(OPS_PORT), "--admin-pass", "local-pass-2127"];

beforeEach(() => {
  resetCommandInstanceGuards();
  simulateProvableInstances();
  setInstancePairOsReadsForTests({
    listeners: () => ({ kind: "listeners", pids: [4242] }),
    birth: () => ({ kind: "birth", id: "pid-4242" }),
    commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
  });
});

const commandCalls = (calls: Call[]) => calls.filter((call) => call.url === POST_URL);

describe("a missing principal (flair#2127)", () => {
  for (const [verb, id] of [["disable", "alice"], ["enable", "bob"]] as const) {
    test(`${verb}: a missing id refuses by name and reports no success`, async () => {
      const result = await runPrincipal(statusArgs(verb, id), (call) =>
        call.url === POST_URL ? Response.json({ error: "agent_not_found" }, { status: 404 }) : pairAnswer(call));
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`no principal ${id}`);
      expect(result.stdout).not.toContain("Principal");
      expect(commandCalls(result.calls)).toHaveLength(1);
    });
  }

  test("an existing principal prints the stored status", async () => {
    const result = await runPrincipal(statusArgs("disable", "alice"), (call) =>
      call.url === POST_URL
        ? Response.json({ op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } })
        : pairAnswer(call));
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Principal 'alice' deactivated (stored status: deactivated)");
    expect(commandCalls(result.calls)[0].body).toEqual({ op: "status", id: "alice", status: "deactivated" });
  });

  test("an unusable answer is never reported as a missing principal", async () => {
    const result = await runPrincipal(statusArgs("disable", "alice"), (call) =>
      call.url === POST_URL ? Response.json({ error: "agent_lookup_failed" }, { status: 503 }) : pairAnswer(call));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain("no principal");
    expect(result.stdout).not.toContain("deactivated");
  });

  test("promote: an absent target refuses by name and reports no success", async () => {
    const result = await runPrincipal(promoteArgs("carol"), (call) =>
      call.url === POST_URL ? Response.json({ error: "agent_not_found" }, { status: 404 }) : pairAnswer(call));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no principal carol");
    expect(result.stdout).not.toContain("trust tier set");
    expect(commandCalls(result.calls)).toHaveLength(1);
  });
});

/**
 * The `flair principal add` regressions from before slice 2a, restored
 * unchanged: add still writes through the operations API, so its stub and its
 * spawned CLI are the ones those cases used.
 */
const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");

interface Observed { operation: string; body: any }
type Mode = "ok" | "missing" | "unreadable" | "envelope-empty" | "envelope-row" | "skip-insert-bad-reread";

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "", FLAIR_OPS_TARGET: "", ...env };
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
      cwd: env.HOME,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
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

async function startStub() {
  const seen: Observed[] = [];
  let mode: Mode = "ok";
  let readStatus = "deactivated";
  let searchByIdReads = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ operation: body.operation, body });
      res.setHeader("Content-Type", "application/json");
      if (body.operation === "update") {
        // Harper answers an update for an id with no row; the guard must not
        // depend on this being false.
        res.writeHead(200);
        res.end(JSON.stringify({ update_hashes: [body.records[0].id], skipped_hashes: [] }));
        return;
      }
      if (mode === "skip-insert-bad-reread") {
        if (body.operation === "sql") {
          res.writeHead(200);
          res.end("[]");
          return;
        }
        if (body.operation === "search_by_id") {
          searchByIdReads += 1;
          res.writeHead(200);
          res.end(searchByIdReads === 1 ? "[]" : '{"error":"read failed","results":[]}');
          return;
        }
        if (body.operation === "insert") {
          res.writeHead(200);
          res.end(JSON.stringify({ inserted_hashes: [], skipped_hashes: [body.records[0].id] }));
          return;
        }
      }
      if (mode === "envelope-empty") {
        res.writeHead(200);
        res.end('{"error":"read failed","results":[]}');
        return;
      }
      if (mode === "envelope-row") {
        res.writeHead(200);
        res.end(JSON.stringify({ error: "read failed", results: [{ id: "carol", kind: "agent" }] }));
        return;
      }
      if (mode === "missing") {
        res.writeHead(200);
        res.end("[]");
        return;
      }
      if (mode === "unreadable") {
        res.writeHead(200);
        res.end('{"error":"secret-response-token"}');
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify([{ id: body.search_value, status: readStatus }]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    seen,
    port,
    setMode: (m: Mode) => { mode = m; searchByIdReads = 0; },
    setReadStatus: (s: string) => { readStatus = s; },
  };
}

let stub: Awaited<ReturnType<typeof startStub>>;
let scratch: string;

describe("principal add keeps its pre-existing read guards (flair#2127)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-2127-home-"));
    stub = await startStub();
  }, 120_000);
  afterAll(async () => {
    stub.server.closeAllConnections();
    await new Promise<void>((resolve) => stub.server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const [label, mode] of [
    ["an error envelope with an empty results array", "envelope-empty"],
    ["an error envelope with a matching row", "envelope-row"],
  ] as const) {
    test(`add: ${label} refuses before a key or row is written`, async () => {
      stub.seen.length = 0;
      stub.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}`);
      const result = await runCli(
        [
          "principal", "add", "carol",
          "--ops-port", String(stub.port),
          "--port", "2",
          "--admin-pass", "local-pass-2127",
          "--admin-user", "admin",
          "--keys-dir", keysDir,
        ],
        { HOME: scratch },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("could not read agent 'carol'");
      expect(existsSync(keysDir) ? readdirSync(keysDir).filter((name) => name.startsWith("carol")) : []).toEqual([]);
      expect(stub.seen.map((x) => x.operation)).not.toContain("insert");
      expect(stub.seen.map((x) => x.operation)).not.toContain("update");
    }, 25_000);
  }


  test("add: a prepare answer that is not the closed shape refuses before any key or write", async () => {
    stub.seen.length = 0;
    stub.setMode("skip-insert-bad-reread");
    const requests: string[] = [];
    const listener = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "carol" }));
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const listenerAddress = listener.address();
    const httpPort = typeof listenerAddress === "object" && listenerAddress ? listenerAddress.port : 0;
    try {
      const result = await runCli(
        [
          "principal", "add", "carol",
          "--ops-port", String(stub.port),
          "--port", String(httpPort),
          "--admin-pass", "local-pass-2127",
          "--admin-user", "admin",
          "--keys-dir", join(scratch, "keys-skip"),
        ],
        { HOME: scratch },
      );
      expect(result.code).not.toBe(0);
      // flair#3489 slice 2b-i — the create is one administrator command; this
      // answer is not the closed prepare shape, so the command refuses with no
      // key, no insert and no write-back.
      expect(result.stderr).toContain("could not confirm that the preparation read");
      // Either the destination guard refuses the pair before it leaves this
      // process, or the answer is malformed: no write-back request follows
      // either way.
      expect(requests.every((line) => line === "POST /AgentAdminMutation")).toBe(true);
      expect(stub.seen.map((x) => x.operation)).toEqual(["sql", "search_by_id"]);
      expect(existsSync(join(scratch, "keys-skip", "carol.key"))).toBe(false);
    } finally {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  }, 25_000);
});
