/**
 * request-deadline-2789.test.ts — the whole-request deadline in
 * `sendJsonRequest` (src/lib/auth-resolve.ts), its unknown-outcome error for
 * writes, and `rem restore`'s handling of that outcome (flair#2789).
 *
 * Every test that uses a server talks to a real HTTP server (node:http); fetch
 * is never mocked. The never-answer and headers-then-stall servers are bounded
 * by the deadline under test, not by the test's own timer. The default-constant
 * test starts no server. The alternate-port describe spawns the built CLI with
 * a scratch HOME that names the primary port in harper-config.yaml and the
 * alternate in config.yaml, with no explicit base URL.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import {
  ApiRequestOutcomeUnknown,
  ApiRequestTimeout,
  DEFAULT_REQUEST_DEADLINE_MS,
  REQUEST_DEADLINE_ENV,
  REM_REQUEST_DEADLINE_ENV,
  resolveRequestDeadlineMs,
  sendJsonRequest,
  tryAgentKeyFloor,
} from "../../src/lib/auth-resolve.ts";
import { applySnapshot, formatUnknownState, type ApiCall } from "../../src/rem/restore.ts";
import { runNightlyCycle, type RunnerOpts } from "../../src/rem/runner.ts";
import { summarizeNightlyOutcome, longRemRequestDeadline, REM_WORK_REQUEST_DEADLINE_MS } from "../../src/commands/rem.ts";
import { createSnapshot } from "../../src/rem/snapshot.ts";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";

const ADMIN_AUTH = `Basic ${Buffer.from("admin:stub-pass").toString("base64")}`;

interface StubServer {
  baseUrl: string;
  requests: Array<{ method: string; path: string }>;
  close: () => void;
}

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<StubServer> {
  const requests: Array<{ method: string; path: string }> = [];
  const server: Server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", path: new URL(req.url ?? "/", "http://127.0.0.1").pathname });
    handler(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}

const servers: StubServer[] = [];
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<StubServer> {
  const server = await startServer(handler);
  servers.push(server);
  return server;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()!.close();
});

// The built-CLI cases send an admin credential, which leaves only through the
// credential guard (flair#3232): the CLI is pointed at a Harper-shaped front
// that relays every request and answer to the stub unchanged.
const fronts = harperShapedFronts();
afterEach(() => fronts.stopAll());
/** The URL of a Harper-shaped front for `server`. */
const frontUrl = (server: StubServer): Promise<string> => fronts.front(server.baseUrl);

const neverAnswer = (_req: IncomingMessage, _res: ServerResponse) => { /* accept, never answer */ };
const headersThenStall = (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
  res.write("{");
  // never end the body
};
const answerSoon = (body: unknown, ms = 50) => (_req: IncomingMessage, res: ServerResponse) => {
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }, ms);
};

describe("sendJsonRequest — whole-request deadline (flair#2789)", () => {
  test("a server that never answers ends a PUT at the deadline with an unknown outcome", async () => {
    const server = await serve(neverAnswer);
    const started = Date.now();
    const saved = process.env[REQUEST_DEADLINE_ENV];
    let error: unknown;
    try {
      process.env[REQUEST_DEADLINE_ENV] = "150";
      await sendJsonRequest(new URL(`${server.baseUrl}/Memory/m1`), "PUT", { content: "x" }, ADMIN_AUTH, true);
    } catch (err) {
      error = err;
    } finally {
      if (saved === undefined) delete process.env[REQUEST_DEADLINE_ENV];
      else process.env[REQUEST_DEADLINE_ENV] = saved;
    }
    expect(error).toBeInstanceOf(ApiRequestOutcomeUnknown);
    const unknown = error as ApiRequestOutcomeUnknown;
    expect(unknown.method).toBe("PUT");
    expect(unknown.path).toBe("/Memory/m1");
    expect(unknown.deadlineMs).toBe(150);
    expect(unknown.status).toBeUndefined();
    expect(unknown.message).toContain("may or may not have taken effect");
    expect(unknown.message).toContain(REQUEST_DEADLINE_ENV);
    expect(unknown.message).not.toContain("stub-pass");
    expect(Date.now() - started).toBeLessThan(1500);
  }, 5_000);

  test("the same server ends a GET with an ordinary timeout, not an unknown outcome", async () => {
    const server = await serve(neverAnswer);
    let error: unknown;
    try {
      await sendJsonRequest(new URL(`${server.baseUrl}/Memory?agentId=a`), "GET", undefined, ADMIN_AUTH, true, { deadlineMs: 150 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ApiRequestTimeout);
    expect(error).not.toBeInstanceOf(ApiRequestOutcomeUnknown);
    expect((error as ApiRequestTimeout).message).toContain("did not complete within 150 ms");
    expect((error as ApiRequestTimeout).message).not.toContain("stub-pass");
  }, 5_000);

  test("headers then a stalled body is bounded too: PUT unknown, GET ordinary", async () => {
    const putServer = await serve(headersThenStall);
    let putError: unknown;
    try {
      await sendJsonRequest(new URL(`${putServer.baseUrl}/Soul/s1`), "PUT", {}, ADMIN_AUTH, true, { deadlineMs: 200 });
    } catch (err) {
      putError = err;
    }
    expect(putError).toBeInstanceOf(ApiRequestOutcomeUnknown);
    expect((putError as ApiRequestOutcomeUnknown).status).toBe(200);

    const getServer = await serve(headersThenStall);
    let getError: unknown;
    try {
      await sendJsonRequest(new URL(`${getServer.baseUrl}/Soul?agentId=a`), "GET", undefined, ADMIN_AUTH, true, { deadlineMs: 200 });
    } catch (err) {
      getError = err;
    }
    expect(getError).toBeInstanceOf(ApiRequestTimeout);
    expect(getError).not.toBeInstanceOf(ApiRequestOutcomeUnknown);
    expect((getError as ApiRequestTimeout).status).toBe(200);
  }, 8_000);

  test("a slow answer inside the deadline is unchanged", async () => {
    const server = await serve(answerSoon({ ok: true }, 50));
    const result = await sendJsonRequest(new URL(`${server.baseUrl}/Memory/m1`), "POST", { content: "x" }, ADMIN_AUTH, true, { deadlineMs: 1_000 });
    expect(result).toEqual({ ok: true });
  }, 5_000);

  test("an invalid env value is refused before any request is sent", async () => {
    const server = await serve(answerSoon({ ok: true }, 0));
    const saved = process.env[REQUEST_DEADLINE_ENV];
    try {
      for (const value of ["abc", "0", "-1", "1.5", "3600001"]) {
        process.env[REQUEST_DEADLINE_ENV] = value;
        await expect(
          sendJsonRequest(new URL(`${server.baseUrl}/Memory/m1`), "PUT", {}, ADMIN_AUTH, true),
        ).rejects.toThrow(`${REQUEST_DEADLINE_ENV} must be an integer from 1 to 3600000`);
      }
      expect(server.requests).toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env[REQUEST_DEADLINE_ENV];
      else process.env[REQUEST_DEADLINE_ENV] = saved;
    }
  }, 5_000);

  test("the default deadline is five minutes", () => {
    const saved = process.env[REQUEST_DEADLINE_ENV];
    try {
      delete process.env[REQUEST_DEADLINE_ENV];
      expect(DEFAULT_REQUEST_DEADLINE_MS).toBe(300_000);
    } finally {
      if (saved !== undefined) process.env[REQUEST_DEADLINE_ENV] = saved;
    }
  });
});

function writeAgentKey(keysDir: string, agentId: string): void {
  mkdirSync(keysDir, { recursive: true });
  const kp = nacl.sign.keyPair();
  writeFileSync(join(keysDir, `${agentId}.key`), Buffer.from(kp.secretKey.slice(0, 32)));
  chmodSync(join(keysDir, `${agentId}.key`), 0o600);
}

describe("tryAgentKeyFloor — an unknown outcome stops the floor (flair#2789)", () => {
  test("the second key's request never arrives", async () => {
    const keysDir = mkdtempSync(join(tmpdir(), "flair-2789-keys-"));
    try {
      writeAgentKey(keysDir, "agent-a");
      writeAgentKey(keysDir, "agent-b");
      const server = await serve(neverAnswer);
      let error: unknown;
      try {
        await tryAgentKeyFloor(new URL(`${server.baseUrl}/Memory/m1`), "PUT", { content: "x" }, keysDir, { deadlineMs: 150 });
      } catch (err) {
        error = err;
      }
      // The floor must have stopped at the first key: a second request is the
      // blind replay this change forbids. Give it time to arrive if it would.
      await new Promise((r) => setTimeout(r, 300));
      expect(server.requests).toHaveLength(1);
      expect(error).toBeInstanceOf(ApiRequestOutcomeUnknown);
    } finally {
      rmSync(keysDir, { recursive: true, force: true });
    }
  }, 5_000);
});

describe("rem restore — an unknown write is recorded, never reported failed (flair#2789)", () => {
  test("a write that commits only after the deadline is unknown, and the post-restore read runs before it", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    let putReceived = 0;
    let commit: (() => void) | undefined;
    let noteCommit: (() => void) | undefined;
    const committed = new Promise<void>((resolve) => { noteCommit = resolve; });
    const server = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/Memory") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([...rows.values()]));
        // The post-restore read has its answer: now the held write lands.
        commit?.();
        commit = undefined;
        return;
      }
      if (req.method === "GET" && url.pathname === "/Soul") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/AdminMemoryCandidates/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [], hasMore: false }));
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/Memory/")) {
        putReceived++;
        const id = decodeURIComponent(url.pathname.split("/")[2]!);
        const body = { id, agentId: "agent-a", content: "restored", durability: "persistent" };
        // Held until the post-restore read, so the row lands after the client
        // gave up on the response.
        commit = () => {
          rows.set(id, body);
          noteCommit?.();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        return;
      }
      if (req.method === "PUT" || req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const root = mkdtempSync(join(tmpdir(), "flair-2789-restore-"));
    try {
      const snapshot = await createSnapshot({
        agentId: "agent-a",
        flairVersion: "0.0.0-test",
        memories: [{ id: "m1", agentId: "agent-a", content: "restored", durability: "persistent" }],
        soul: null,
        pendingCandidateCount: 0,
        rootOverride: join(root, "snapshots"),
      });
      // Only the PUT runs out of time; the reads have to succeed.
      const apiCall: ApiCall = (method, path, body) =>
        sendJsonRequest(new URL(path, server.baseUrl), method, body, ADMIN_AUTH, true, { deadlineMs: method === "PUT" ? 100 : 10_000 });

      const result = await applySnapshot({
        agentId: "agent-a",
        snapshotPath: snapshot.path,
        flairVersion: "0.0.0-test",
        apiCall,
        preRestoreSnapshotRoot: join(root, "pre"),
        tmpRootOverride: root,
      });

      expect(putReceived).toBe(1);
      expect(result.unknown.memories).toEqual(["m1"]);
      expect(result.errors).toEqual([]);
      expect(result.status).toBe("unresolved");
      expect(result.restored.memories).toBe(0);
      const state = result.verified?.unknownStates.find((s) => s.id === "m1");
      expect(state).toEqual({ entity: "memory", id: "m1", present: false });
      const line = formatUnknownState(state!);
      expect(line).toContain("absent from the verification read");
      expect(line).toContain("unresolved and its state is unverified");
      expect(line).not.toContain("present in the verification read");

      // The post-restore read ran first and saw no row. The write then
      // commits, so the row IS present afterwards: the client's absence read
      // is not evidence that the write did not land.
      await committed;
      expect(rows.has("m1"), "the delayed commit did not store the row").toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test("an unknown DELETE stops that id's write: no PUT for it, and the result is unresolved", async () => {
    const rows = new Map<string, Record<string, unknown>>([
      ["m1", { id: "m1", agentId: "agent-a", content: "current", durability: "persistent" }],
    ]);
    const server = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/Memory") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([...rows.values()]));
        return;
      }
      if (req.method === "GET" && url.pathname === "/Soul") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/AdminMemoryCandidates/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [], hasMore: false }));
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/Memory/m1") {
        return; // accept, never answer: the client's deadline decides
      }
      if (req.method === "PUT" || req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const root = mkdtempSync(join(tmpdir(), "flair-2789-restore-del-"));
    try {
      const snapshot = await createSnapshot({
        agentId: "agent-a",
        flairVersion: "0.0.0-test",
        memories: [{ id: "m1", agentId: "agent-a", content: "restored", durability: "persistent" }],
        soul: null,
        pendingCandidateCount: 0,
        rootOverride: join(root, "snapshots"),
      });
      // Only the DELETE runs out of time; the reads have to succeed.
      const apiCall: ApiCall = (method, path, body) =>
        sendJsonRequest(new URL(path, server.baseUrl), method, body, ADMIN_AUTH, true, { deadlineMs: method === "DELETE" ? 150 : 10_000 });

      const result = await applySnapshot({
        agentId: "agent-a",
        snapshotPath: snapshot.path,
        flairVersion: "0.0.0-test",
        apiCall,
        preRestoreSnapshotRoot: join(root, "pre"),
        tmpRootOverride: root,
      });

      expect(server.requests.filter((r) => r.method === "PUT")).toEqual([]);
      expect(result.unknown.memories).toEqual(["m1"]);
      expect(result.skippedAfterUnknownDelete.memories).toEqual(["m1"]);
      expect(result.restored.memories).toBe(0);
      expect(result.errors).toEqual([]);
      expect(result.status).toBe("unresolved");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("rem nightly runner — a deadline expiry on a long route is unresolved, not failed (flair#2789)", () => {
  let root: string;
  let calls: Array<{ method: string; path: string }>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "flair-2789-runner-"));
    calls = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function baseApi(): ApiCall {
    return async (method, path) => {
      calls.push({ method, path });
      if (method === "GET" && path.startsWith("/Memory")) return [];
      if (method === "GET" && path.startsWith("/Soul")) return [];
      if (method === "POST" && path === "/MemoryMaintenance") return { expired: 0, archived: 0, total: 0, errors: 0 };
      if (method === "POST" && path === "/ReflectMemories") {
        return { candidates: [], count: 0, model: "default", gathered: 0, unreflected: 0 };
      }
      if (method === "POST" && path === "/MemoryDedupStats") {
        return { clusterCount: 0, largestClusterSize: 0, totalMemoriesInClusters: 0, computedAt: "2026-10-24T00:00:00.000Z" };
      }
      throw new Error(`unexpected api call: ${method} ${path}`);
    };
  }

  function runnerOpts(overrides: Partial<RunnerOpts> = {}): RunnerOpts {
    return {
      agentId: "agent-a",
      flairVersion: "0.0.0-test",
      apiCall: baseApi(),
      snapshotRoot: join(root, "snapshots"),
      logPath: join(root, "logs", "rem-nightly.jsonl"),
      pauseFlagPath: join(root, "rem.paused"),
      envPaused: false,
      healthProbe: async () => ({ ok: true, elapsedMs: 1 }),
      ...overrides,
    };
  }

  function throwingOn(route: string): ApiCall {
    const base = baseApi();
    return async (method, path, body) => {
      if (method === "POST" && path === route) {
        calls.push({ method, path });
        throw new ApiRequestOutcomeUnknown(method, path, 900_000, undefined, "explicit");
      }
      return base(method, path, body);
    };
  }

  test("maintenance's expiry ends the cycle unresolved, with no failed status and no distillation", async () => {
    const result = await runNightlyCycle(runnerOpts({ apiCall: throwingOn("/MemoryMaintenance") }));

    expect(result.status).toBe("unresolved");
    expect(result.logRow.status).toBe("unresolved");
    expect(result.logRow.errors).toEqual([]);
    expect(result.logRow.outcomeUnknown).toHaveLength(1);
    expect(result.logRow.outcomeUnknown![0]).toContain("may or may not have taken effect");
    expect(calls.some((c) => c.path === "/ReflectMemories")).toBe(false);
  }, 15_000);

  test("reflection's expiry is carried as unresolved through the runner and its log, not failed", async () => {
    const result = await runNightlyCycle(runnerOpts({ apiCall: throwingOn("/ReflectMemories") }));

    expect(result.status).toBe("unresolved");
    expect(result.logRow.status).toBe("unresolved");
    expect(result.logRow.errors).toEqual([]);
    expect(result.logRow.outcomeUnknown).toHaveLength(1);
    expect(result.logRow.outcomeUnknown![0]).toContain("distillation");
    expect(result.logRow.outcomeUnknown![0]).toContain("may or may not have taken effect");
    expect(calls.some((c) => c.path === "/MemoryMaintenance")).toBe(true);
  }, 15_000);

  test("the nightly report exits 3 for an unknown outcome, 1 for an ordinary failure, 0 otherwise", () => {
    expect(summarizeNightlyOutcome({ errors: [], skips: [], outcomeUnknown: ["maintenance: x"] }).exitCode).toBe(3);
    expect(summarizeNightlyOutcome({ errors: ["dedup: forbidden"], skips: [], outcomeUnknown: ["maintenance: x"] }).exitCode).toBe(3);
    expect(summarizeNightlyOutcome({ errors: ["dedup: forbidden"], skips: [] }).exitCode).toBe(1);
    expect(summarizeNightlyOutcome({ errors: [], skips: [] }).exitCode).toBe(0);
  });
});

describe("rem long-route deadline (flair#2789)", () => {
  const REM_ROUTES = ["/MemoryMaintenance", "/ReflectMemories", "/MemoryDedupStats", "/AutoPromoteCandidates"];

  test("one deadline covers every REM work route and nothing else", () => {
    expect(REM_WORK_REQUEST_DEADLINE_MS).toBe(1_800_000);
    for (const path of REM_ROUTES) {
      expect(longRemRequestDeadline("POST", path, {})).toEqual({ deadlineMs: 1_800_000, deadlineSource: "rem" });
    }
    expect(longRemRequestDeadline("GET", "/MemoryMaintenance", {})).toEqual({});
    expect(longRemRequestDeadline("POST", "/ConsolidateMemories", {})).toEqual({});
  });

  test("FLAIR_REM_REQUEST_TIMEOUT_MS changes the REM work deadline, not another route", () => {
    const env = { [REM_REQUEST_DEADLINE_ENV]: "2400000" };
    for (const path of REM_ROUTES) {
      expect(longRemRequestDeadline("POST", path, env)).toEqual({ deadlineMs: 2_400_000, deadlineSource: "rem" });
    }
    expect(longRemRequestDeadline("POST", "/ConsolidateMemories", env)).toEqual({});
  });

  test("empty and whitespace values of both variables behave as unset", () => {
    for (const value of ["", "   ", "\t\n"]) {
      expect(longRemRequestDeadline("POST", "/AutoPromoteCandidates", { [REM_REQUEST_DEADLINE_ENV]: value })).toEqual({
        deadlineMs: 1_800_000,
        deadlineSource: "rem",
      });
      expect(resolveRequestDeadlineMs(undefined, { [REQUEST_DEADLINE_ENV]: value })).toBe(DEFAULT_REQUEST_DEADLINE_MS);
    }
  });

  test("an invalid FLAIR_REM_REQUEST_TIMEOUT_MS is refused before any request is sent", async () => {
    const server = await serve(answerSoon({ ok: true }, 0));
    for (const value of ["abc", "0", "-1", "1.5", "3600001"]) {
      const env = { [REM_REQUEST_DEADLINE_ENV]: value };
      const attempt = async () => {
        const opts = longRemRequestDeadline("POST", "/AutoPromoteCandidates", env);
        await sendJsonRequest(new URL(`${server.baseUrl}/AutoPromoteCandidates`), "POST", {}, ADMIN_AUTH, true, opts);
      };
      await expect(attempt()).rejects.toThrow(`${REM_REQUEST_DEADLINE_ENV} must be an integer from 1 to 3600000`);
    }
    expect(server.requests).toHaveLength(0);
  }, 5_000);

  test("an invalid FLAIR_REQUEST_TIMEOUT_MS does not refuse a REM work route", async () => {
    const saved = process.env[REQUEST_DEADLINE_ENV];
    try {
      process.env[REQUEST_DEADLINE_ENV] = "abc";
      const server = await serve(answerSoon({ ok: true }, 0));
      const opts = longRemRequestDeadline("POST", "/MemoryMaintenance", {
        [REM_REQUEST_DEADLINE_ENV]: "2400000",
      });
      const result = await sendJsonRequest(new URL(`${server.baseUrl}/MemoryMaintenance`), "POST", {}, ADMIN_AUTH, true, opts);
      expect(result).toEqual({ ok: true });
      expect(server.requests).toEqual([{ method: "POST", path: "/MemoryMaintenance" }]);
    } finally {
      if (saved === undefined) delete process.env[REQUEST_DEADLINE_ENV];
      else process.env[REQUEST_DEADLINE_ENV] = saved;
    }
  }, 5_000);

  test("an explicit deadline is returned before the shared value is parsed", () => {
    expect(resolveRequestDeadlineMs(900_000, { [REQUEST_DEADLINE_ENV]: "abc" })).toBe(900_000);
  });

  test("an invalid FLAIR_REM_REQUEST_TIMEOUT_MS does not refuse a non-REM request", async () => {
    const server = await serve(answerSoon({ ok: true }, 0));
    const opts = longRemRequestDeadline("POST", "/ConsolidateMemories", { [REM_REQUEST_DEADLINE_ENV]: "abc" });
    expect(opts).toEqual({});
    const result = await sendJsonRequest(new URL(`${server.baseUrl}/ConsolidateMemories`), "POST", {}, ADMIN_AUTH, true, opts);
    expect(result).toEqual({ ok: true });
    expect(server.requests).toEqual([{ method: "POST", path: "/ConsolidateMemories" }]);
  }, 5_000);

  test("a REM work route expiry from the 1,800 s default names the REM variable and its range in the unknown-outcome message", () => {
    const opts = longRemRequestDeadline("POST", "/MemoryMaintenance", {});
    expect(opts.deadlineMs).toBe(1_800_000);
    expect(opts.deadlineSource).toBe("rem");
    const unknown = new ApiRequestOutcomeUnknown("POST", "/MemoryMaintenance", opts.deadlineMs!, undefined, opts.deadlineSource!);
    expect(unknown.message).toContain("within 1800000 ms (FLAIR_REM_REQUEST_TIMEOUT_MS)");
    expect(unknown.message).toContain("Raise FLAIR_REM_REQUEST_TIMEOUT_MS (1 to 3600000)");
    expect(unknown.message).not.toContain("FLAIR_REQUEST_TIMEOUT_MS");
    expect(unknown.message).not.toContain("sets its own deadline");
    // Error-class formatting only: every REM work route is POST, so an expiry
    // there raises ApiRequestOutcomeUnknown. This GET is constructed directly
    // to check that the timeout class names the variable without its range.
    const timeout = new ApiRequestTimeout("GET", "/Health", opts.deadlineMs!, undefined, opts.deadlineSource!);
    expect(timeout.message).toContain("within 1800000 ms (FLAIR_REM_REQUEST_TIMEOUT_MS)");
    expect(timeout.message).not.toContain("FLAIR_REQUEST_TIMEOUT_MS");
  });

  test("an explicit deadline no variable changes keeps the command's-own-deadline remedy", () => {
    const unknown = new ApiRequestOutcomeUnknown("PUT", "/Memory/m1", 900_000, undefined, "explicit");
    expect(unknown.message).toContain("This command sets its own deadline");
    expect(unknown.message).not.toContain("FLAIR_REQUEST_TIMEOUT_MS");
    expect(unknown.message).not.toContain("FLAIR_REM_REQUEST_TIMEOUT_MS");
    const timeout = new ApiRequestTimeout("GET", "/Health", 900_000, undefined, "explicit");
    expect(timeout.message).not.toContain("FLAIR_REQUEST_TIMEOUT_MS");
    expect(timeout.message).not.toContain("FLAIR_REM_REQUEST_TIMEOUT_MS");
  });
});

describe("api() — a write with an unknown outcome is not replayed on the alternate configured port (flair#2789)", () => {
  const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
  const CHILD_DEADLINE_MS = 20_000;
  // For the cases that wait for the deadline. It also covers the CLI's check of the listener, the relay
  // and the answers before it, and on a busy machine these need more than 150 ms.
  const EXPIRING_MS = "2000";

  function runCli(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("FLAIR_") && !key.startsWith("HDB_")) childEnv[key] = value;
      }
      Object.assign(childEnv, env);
      const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
        cwd: env.HOME,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        // Literal so the spawn-budget gate sees a deadline (flair#1807).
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

  /**
   * A scratch HOME shaped as the CLI resolves a default install: Harper's
   * record in ~/.flair/data names the primary port, and ~/.flair/config.yaml
   * names the alternate. No FLAIR_URL is set for the run.
   */
  function scratchHome(primaryPort: number, alternatePort: number): string {
    const home = mkdtempSync(join(tmpdir(), "flair-2789-altport-"));
    const flairDir = join(home, ".flair");
    mkdirSync(join(flairDir, "data"), { recursive: true });
    writeFileSync(join(flairDir, "data", "harper-config.yaml"), `http:\n  port: ${primaryPort}\n`);
    writeFileSync(join(flairDir, "config.yaml"), `port: ${alternatePort}\n`);
    return home;
  }

  /**
   * A port that refuses connections: nothing listens there, and a process that
   * asks for any free port never gets one below 1024.
   */
  const REFUSED_PORT = 4;

  const memoryAdd = ["memory", "add", "--agent", "agent-a", "--admin-pass", "test-pass", "--content", "deadline probe"];

  test("a built-CLI REM work route expiry names FLAIR_REM_REQUEST_TIMEOUT_MS, not the shared variable", async () => {
    ensureCliBuild();
    const primary = await serve(neverAnswer);
    const home = mkdtempSync(join(tmpdir(), "flair-2789-rem-deadline-"));
    try {
      const result = await runCli(["rem", "light", "--agent", "agent-a"], {
        HOME: home,
        FLAIR_URL: await frontUrl(primary),
        FLAIR_ADMIN_PASS: "test-pass",
        FLAIR_REM_REQUEST_TIMEOUT_MS: EXPIRING_MS,
        NO_COLOR: "1",
      });
      const detail = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
      expect(primary.requests.filter((r) => r.method === "POST" && r.path === "/MemoryMaintenance"), detail).toHaveLength(1);
      expect(result.code, detail).toBe(3);
      expect(result.stderr, detail).toContain("Unknown outcome:");
      expect(result.stderr, detail).toContain("FLAIR_REM_REQUEST_TIMEOUT_MS");
      expect(result.stderr, detail).toContain("Raise FLAIR_REM_REQUEST_TIMEOUT_MS (1 to 3600000)");
      expect(result.stderr, detail).not.toContain("FLAIR_REQUEST_TIMEOUT_MS");
      expect(result.stderr, detail).not.toContain("sets its own deadline");
      expect(result.stderr, detail).not.toContain("test-pass");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("a write whose deadline expires exits 3 and the alternate configured port receives no request", async () => {
    ensureCliBuild();
    const primary = await serve(neverAnswer);
    const alternate = await serve(answerSoon({ ok: true }, 0));
    const home = scratchHome(
      Number(new URL(await frontUrl(primary)).port),
      Number(new URL(await frontUrl(alternate)).port),
    );
    try {
      const result = await runCli(memoryAdd, { HOME: home, FLAIR_REQUEST_TIMEOUT_MS: EXPIRING_MS, NO_COLOR: "1" });
      const detail = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
      expect(alternate.requests, detail).toEqual([]);
      expect(result.code, detail).toBe(3);
      expect(result.stderr, detail).toContain("Unknown outcome:");
      expect(result.stderr, detail).toContain("may or may not have taken effect");
      expect(result.stderr, detail).toContain("Raise FLAIR_REQUEST_TIMEOUT_MS (1 to 3600000)");
      expect(primary.requests.filter((r) => r.method === "PUT"), detail).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("a connect-refused first target falls back to the alternate configured port", async () => {
    ensureCliBuild();
    const alternate = await serve(answerSoon({ ok: true }, 0));
    const home = scratchHome(REFUSED_PORT, Number(new URL(await frontUrl(alternate)).port));
    try {
      // The answer of the alternate has to arrive, so the default deadline of five minutes applies.
      const result = await runCli(memoryAdd, { HOME: home, NO_COLOR: "1" });
      const detail = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
      expect(result.code, detail).toBe(0);
      expect(alternate.requests.filter((r) => r.method === "PUT"), detail).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("an unknown DELETE's id is printed when post-restore verification did not complete", async () => {
    ensureCliBuild();
    let memoryReads = 0;
    const server = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/Memory") {
        memoryReads++;
        if (memoryReads === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "m1", agentId: "agent-a", content: "current", durability: "persistent" }]));
          return;
        }
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "verification read failed" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/Soul") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/AdminMemoryCandidates/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [], hasMore: false }));
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/Memory/")) {
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    const front = await fronts.pair(server.baseUrl, "");
    const home = mkdtempSync(join(tmpdir(), "flair-2789-unknown-"));
    const passDir = mkdtempSync(join(tmpdir(), "flair-2789-unknown-pass-"));
    try {
      const passFile = join(passDir, "restore-admin-pass");
      writeFileSync(passFile, "stub-pass", { mode: 0o600 });
      const created = await createSnapshot({
        agentId: "agent-a",
        flairVersion: "0.0.0-test",
        memories: [{ id: "m1", agentId: "agent-a", content: "restored", durability: "persistent" }],
        soul: null,
        pendingCandidateCount: 0,
        rootOverride: join(home, ".flair", "snapshots"),
      });
      const stem = created.path.split("/").pop()!.replace(/\.tar\.gz$/, "");
      const result = await runCli(
        ["rem", "restore", stem, "--agent", "agent-a", "--apply", "--admin-pass-file", passFile],
        { HOME: home, FLAIR_URL: front.url, FLAIR_OPS_PORT: front.opsUrl.split(":").pop()!, FLAIR_REQUEST_TIMEOUT_MS: EXPIRING_MS, NO_COLOR: "1" },
      );
      const detail = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
      expect(result.code, detail).toBe(3);
      expect(result.stdout, detail).toContain("Status:       unresolved");
      expect(result.stdout, detail).toContain("memory m1: post-restore verification did not complete");
      expect(result.stdout, detail).not.toContain("stub-pass");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(passDir, { recursive: true, force: true });
    }
  }, 30_000);
});
