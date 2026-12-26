/**
 * long-request-commands-3646.test.ts — `flair backup --ops-timeout-ms` and
 * `flair federation reachability --peer-timeout` can wait longer than 300 s,
 * when Node's `fetch` ends a request (flair#3646). The built CLI runs under
 * Node, because Bun's `fetch` has no such limit.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ensureCliBuild, spawnCli } from "../helpers/build-cli-once.js";
import { startHarperShapedFront } from "../helpers/harper-shaped-instance.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const SHORT_FETCH_LIMITS = join(import.meta.dirname, "..", "helpers", "short-fetch-limits.mjs");

const servers: Server[] = [];
const stops: Array<() => Promise<void>> = [];
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  await Promise.all(stops.splice(0).map((stop) => stop()));
});
beforeAll(() => ensureCliBuild(), 200_000);

interface Run { code: number | null; signal: string | null; stdout: string; stderr: string }
/** Runs the built CLI. It is stopped after 20 s, so one that does not end by itself has no exit code. */
function cli(args: string[], options: { env?: Record<string, string>; preload?: string } = {}): Promise<Run> {
  const home = tempDir("flair-long-command-");
  const ambient = Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(FLAIR_|HDB_|HARPER_)|_PROXY$/i.test(name));
  const child = spawnCli(args, { cwd: home, env: { ...Object.fromEntries(ambient) as Record<string, string>, HOME: home, NO_COLOR: "1", ...options.env }, timeout: 20_000, preload: options.preload });
  return new Promise((resolve, reject) => {
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (part) => { stdout += part; });
    child.stderr.on("data", (part) => { stderr += part; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
/** A preload under which timers of `ms` run after 0.5 s. */
function shortened(ms: number): string {
  const file = join(tempDir("flair-long-command-preload-"), "shortened.mjs");
  writeFileSync(file, `const [timer, signal] = [globalThis.setTimeout, AbortSignal.timeout];
globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === ${ms} ? 500 : ms, ...args);
AbortSignal.timeout = (ms) => signal.call(AbortSignal, ms === ${ms} ? 500 : ms);
`);
  return file;
}
type Answer = (res: ServerResponse, text: string, req: IncomingMessage) => void;
const now: Answer = (res, text) => { res.end(text); };
const lateHeaders: Answer = (res, text) => { setTimeout(() => res.end(text), 2_500); };
const lateBody: Answer = (res, text) => { res.writeHead(200); res.write(text.slice(0, 3)); setTimeout(() => res.end(text.slice(3)), 2_500); };
const never: Answer = () => {};
const cutOff: Answer = (res) => { res.socket!.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"); };
const unfinished: Answer = (res, text) => { res.writeHead(200); res.write(text.slice(0, 3)); };
const redirect = (location: string): Answer => (res) => { res.writeHead(307, { location }); res.end(); };

describe("flair backup --ops-timeout-ms", () => {
  const rows: Record<string, object[]> = { Agent: [{ id: "agent-a" }], Memory: [{ id: "m1", agentId: "agent-a" }], Soul: [{ id: "s1", agentId: "agent-a" }] };
  /** An instance with one Agent, one Memory, one Soul and no Instance row. The first requests to its operations API get `answers`, in turn. */
  async function instance(answers: Answer[]): Promise<{ args: string[]; ops: string[] }> {
    const ops: string[] = [];
    const rest = await serve((req, res) => { req.resume(); res.end(JSON.stringify(rows[req.url!.split("/")[1]] ?? {})); });
    const operations = await serve(async (req, res) => {
      const { operation, table } = JSON.parse(Buffer.concat(await req.toArray()).toString()) as Record<string, string>;
      ops.push(`${operation} ${table} ${req.headers.authorization?.split(" ")[0]}`);
      (answers[ops.length - 1] ?? now)(res, JSON.stringify(operation === "describe_table" ? { record_count: 1 } : rows[table] ?? []), req);
    });
    const front = await startHarperShapedFront(tempDir("flair-long-command-front-"), rest, operations);
    stops.push(front.stop);
    return { args: ["backup", "--url", front.url, "--ops-target", front.opsUrl, "--admin-pass", "test-pass"], ops };
  }

  test("waits for late headers and a late rest of the body", async () => {
    const { args, ops } = await instance([lateHeaders, lateBody]);
    const output = join(tempDir("flair-long-command-out-"), "archive.json");
    const run = await cli([...args, "--ops-timeout-ms", "300001", "--output", output], { preload: SHORT_FETCH_LIMITS });
    expect(run.code, JSON.stringify(run)).toBe(0);
    expect(JSON.parse(readFileSync(output, "utf-8"))).toMatchObject({ agents: rows.Agent, memories: rows.Memory, souls: rows.Soul });
    expect(ops.slice(0, 2)).toEqual(["describe_table Agent Basic", "search_by_value Agent Basic"]);
  }, 30_000);

  test.each([["headers", never], ["the rest of the body", unfinished]])("names its limit when it ends while it waits for %s, above 300000 as below", async (_name, answer) => {
    for (const limit of ["600000", "1000"]) {
      const { args, ops } = await instance([answer]);
      const run = await cli([...args, "--ops-timeout-ms", limit], { preload: shortened(600_000) });
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stderr).toContain(`Agent row count: request timed out after ${limit}ms`);
      expect(ops).toHaveLength(1);
    }
  }, 45_000);

  test("uses fetch up to 300000", async () => {
    const { args } = await instance([lateHeaders]);
    const run = await cli([...args, "--ops-timeout-ms", "300000"], { preload: SHORT_FETCH_LIMITS });
    expect(run.code, JSON.stringify(run)).toBe(1);
    expect(run.stderr).toContain("Agent row count: request failed");
  }, 30_000);

  test("ends on a redirect, and its location gets no request", async () => {
    const seen: string[] = [];
    const target = await serve((req, res) => { req.resume(); seen.push(req.url!); res.end("{}"); });
    for (const [limit, reason] of [["10000", "request failed"], ["600000", "HTTP 307"]]) {
      const { args, ops } = await instance([redirect(target)]);
      const run = await cli([...args, "--ops-timeout-ms", limit]);
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stderr).toContain(`Agent row count: ${reason}`);
      expect(ops).toHaveLength(1);
    }
    expect(seen).toEqual([]);
  }, 45_000);

  test("sends nothing when the credential guard refuses the destination", async () => {
    const seen: string[] = [];
    // Two addresses, as a real instance has, but the process behind them is not Harper.
    const [url, ops] = await Promise.all([1, 2].map(() => serve((req, res) => { req.resume(); seen.push(req.url!); res.end("{}"); })));
    const run = await cli(["backup", "--url", url, "--ops-target", ops, "--admin-pass", "test-pass", "--ops-timeout-ms", "600000"]);
    expect(run.code, JSON.stringify(run)).toBe(1);
    expect(run.stderr).toContain("unproven_local_instance: refusing to send the admin credential");
    expect(seen).toEqual([]);
  }, 30_000);
});

describe("flair federation reachability --peer-timeout", () => {
  /** Runs the command with one peer per answer and returns its line per peer. */
  async function probe(peers: Record<string, string>, limit: string, preload?: string): Promise<{ run: Run; lines: Record<string, string> }> {
    const list = Object.entries(peers).map(([id, endpoint]) => ({ id, role: "hub", endpoint }));
    const hub = await serve((req, res) => { req.resume(); res.end(JSON.stringify(req.url === "/FederationPeers" ? { peers: list } : { id: "me", role: "spoke", status: "active" })); });
    const run = await cli(["federation", "reachability", "--json", "--peer-timeout", limit], { env: { FLAIR_URL: hub }, preload });
    const results = (JSON.parse(run.stdout) as { results: Array<{ host: string; status: string; detail: string }> }).results;
    return { run, lines: Object.fromEntries(results.filter((r) => r.host in peers).map((r) => [r.host, `${r.status} ${r.detail}`])) };
  }
  const peer = (answer: Answer): Promise<string> => serve((req, res) => { req.resume(); answer(res, '{"ok":true}', req); });

  test("waits for late headers above 300, and uses fetch up to 300", async () => {
    const late = await peer(lateHeaders);
    const [long, short] = await Promise.all([probe({ late }, "300.5", SHORT_FETCH_LIMITS), probe({ late }, "300", SHORT_FETCH_LIMITS)]);
    expect([long.run.code, long.lines]).toEqual([0, { late: "ok hub HTTP 200" }]);
    expect([short.run.code, short.lines]).toEqual([1, { late: "fail hub fetch failed" }]);
  }, 30_000);

  test("names its limit when it ends, above 300 as below", async () => {
    const silent = await peer(never);
    for (const limit of ["600", "1"]) {
      const { run, lines } = await probe({ silent }, limit, shortened(600_000));
      expect([run.code, lines]).toEqual([1, { silent: `fail hub timeout after ${limit}s` }]);
    }
  }, 45_000);

  for (const limit of ["5", "600"]) {
    test(`with ${limit}: takes the status as the answer and does not wait for the body`, async () => {
      const { run, lines } = await probe({ body: await peer(unfinished), cut: await peer(cutOff), denied: await peer((res) => { res.writeHead(401); res.write("{"); }) }, limit);
      expect([run.code, run.stderr, lines]).toEqual([0, "", { body: "ok hub HTTP 200", cut: "ok hub HTTP 200", denied: "ok hub HTTP 401" }]);
    }, 30_000);
  }

  test("takes a redirect as the answer above 300, and follows it up to 300", async () => {
    const seen: string[] = [];
    const target = await serve((req, res) => { req.resume(); seen.push(`${req.method} ${req.url} ${req.headers.authorization}`); res.writeHead(202); res.end(); });
    // Nothing listens on port 4, and it is never handed out as a free port.
    const peers = { moved: await peer(redirect(`${target}/new`)), dead: await peer(redirect("http://127.0.0.1:4/")) };
    const long = await probe(peers, "600");
    expect([long.run.code, long.lines, seen]).toEqual([0, { moved: "ok hub HTTP 307", dead: "ok hub HTTP 307" }, []]);
    const short = await probe(peers, "5");
    expect([short.run.code, short.lines, seen]).toEqual([1, { moved: "ok hub HTTP 202", dead: "fail hub fetch failed" }, ["GET /new undefined"]]);
  }, 30_000);
});
