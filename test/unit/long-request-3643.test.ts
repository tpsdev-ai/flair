/**
 * long-request-3643.test.ts — a request whose deadline is above 300 s waits
 * until that deadline, not only as long as Node's `fetch` does (flair#3643).
 * The cases about that limit run under Node, because Bun's `fetch` has none.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import nacl from "tweetnacl";
import { resolveRequestDeadlineMs, sendJsonRequest } from "../../src/lib/auth-resolve.ts";
import { FETCH_WAIT_LIMIT_MS, sendFetch } from "../../src/lib/long-request.ts";
import { ensureCliBuild, spawnCli } from "../helpers/build-cli-once.js";
import { harperShapedFronts, startHarperShapedFront } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { tempDir } from "../helpers/temp-dir.ts";

const HELPERS = join(import.meta.dirname, "..", "helpers");
const DIST = join(import.meta.dirname, "..", "..", "dist");
const UNKNOWN = "outcome unknown, write may have been applied. Check the server (or the origin it redirected to) before retrying.";

const servers: Server[] = [];
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const fronts = harperShapedFronts();
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  await fronts.stopAll();
});

beforeAll(() => ensureCliBuild(), 200_000);

interface Run { code: number | null; signal: string | null; stdout: string; stderr: string }
function finished(child: ReturnType<typeof spawnCli>): Promise<Run> {
  return new Promise((resolve, reject) => {
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (part) => { stdout += part; });
    child.stderr.on("data", (part) => { stderr += part; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
const ambient = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(FLAIR_|HDB_|HARPER_|NODE_EXTRA)|_PROXY$/i.test(name))) as Record<string, string>;

/** A key directory with a new key for agent-a. */
function agentKeys(): string {
  const keys = join(tempDir("flair-3643-keys-"), "keys");
  mkdirSync(keys);
  writeFileSync(join(keys, "agent-a.key"), Buffer.from(nacl.sign.keyPair().secretKey.slice(0, 32)));
  chmodSync(join(keys, "agent-a.key"), 0o600);
  return keys;
}

describe("flair rem with a server that needs longer than fetch waits", () => {
  /** Headers after 2.5 s, the rest of the body 2.5 s later. In the CLI's process `fetch` waits 1 s for either. */
  const slow = (paths: string[]): RequestListener => (req, res) => {
    req.resume();
    paths.push(`${req.method} ${req.url} ${(req.headers.authorization ?? "").split(" ")[0]}`);
    if (req.url !== "/MemoryMaintenance") { res.end("{}"); return; }
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"stats":');
      setTimeout(() => res.end('{"expired":1,"archived":2,"total":3}}'), 2_500);
    }, 2_500);
  };
  const cli = (args: string[], home: string, env: Record<string, string>, command = ["rem", "light"]) => finished(spawnCli([...command, ...args], {
    cwd: home, env: { ...ambient(), HOME: home, NO_COLOR: "1", ...env }, timeout: 30_000, preload: join(HELPERS, "short-fetch-limits.mjs"),
  }));

  test("waits for the answer, with the admin password through the credential guard and with an agent's signature", async () => {
    const [admin, signed]: string[][] = [[], []];
    const keys = agentKeys();
    const runs = await Promise.all([
      cli([], tempDir("flair-3643-home-"), { FLAIR_URL: await fronts.front(await serve(slow(admin))), FLAIR_ADMIN_PASS: "test-pass" }),
      cli(["--agent", "agent-a"], tempDir("flair-3643-home-"), { FLAIR_URL: await serve(slow(signed)), FLAIR_KEY_DIR: keys }),
    ]);
    for (const run of runs) {
      expect(run.code, JSON.stringify(run)).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).toMatch(/Expired \(deleted\): 1\n\s+Archived \(soft\):\s+2\n\s+Total scanned:\s+3\n/);
    }
    expect(admin).toEqual(["POST /MemoryMaintenance Basic"]);
    expect(signed).toEqual(["POST /MemoryMaintenance TPS-Ed25519", "POST /ConsolidateMemories TPS-Ed25519"]);
  }, 60_000);

  test("flair rem nightly run-once gets the result of a late dedup sweep", async () => {
    const posts: string[] = [];
    const late = (answer: object): RequestListener => (_req, res) => { setTimeout(() => res.end(JSON.stringify(answer)), 2_500); };
    const answers: Record<string, RequestListener> = {
      "/Health": (_req, res) => { res.end("{}"); },
      "/MemoryMaintenance": late({ expired: 0, archived: 0, total: 0 }),
      "/ReflectMemories": late({ candidates: [], count: 0, model: "none", gathered: 0, unreflected: 0 }),
      "/MemoryDedupStats": late({ clusterCount: 7, largestClusterSize: 3, totalMemoriesInClusters: 15, computedAt: "2026-12-26T00:00:00.000Z" }),
    };
    const rest = await serve((req, res) => {
      req.resume();
      if (req.method === "POST") posts.push(`${req.url} ${req.headers.authorization?.split(" ")[0]}`);
      (answers[req.url!] ?? ((_req, other) => { other.end("[]"); }))(req, res);
    });
    const front = await startHarperShapedFront(tempDir("flair-3643-front-"), rest, await serve((req, res) => { req.resume(); res.end("[]"); }));
    try {
      const run = await cli(["--agent", "agent-a", "--ops-port", String(front.opsPort)], tempDir("flair-3643-home-"), { FLAIR_URL: front.url, FLAIR_KEY_DIR: agentKeys(), FLAIR_ADMIN_PASS: "test-pass" }, ["rem", "nightly", "run-once"]);
      expect(run.stdout, JSON.stringify(run)).toContain("Dedup:      7 clusters (15 memories, largest 3)");
      expect(posts).toEqual(["/MemoryMaintenance TPS-Ed25519", "/ReflectMemories TPS-Ed25519", "/MemoryDedupStats Basic"]);
      expect(run.code, JSON.stringify(run)).toBe(0);
    } finally {
      await front.stop();
    }
  }, 60_000);

  test("without an agent's key, sends nothing when the credential guard refuses the destination", async () => {
    const paths: string[] = [];
    const run = await cli([], tempDir("flair-3643-home-"), { FLAIR_URL: await serve(slow(paths)), FLAIR_ADMIN_PASS: "test-pass" });
    expect(run.code, JSON.stringify(run)).toBe(1);
    expect(run.stderr).toContain("unproven_local_instance: refusing to send the admin credential");
    expect(paths).toEqual([]);
  }, 60_000);
});

describe("flair rem light behind a redirect", () => {
  test("names the redirect, and its location gets no request", async () => {
    const seen: string[] = [];
    const target = await serve((req, res) => { req.resume(); seen.push(`target ${req.url}`); res.end("{}"); });
    const url = await fronts.front(await serve((req, res) => { req.resume(); seen.push(req.url!); res.writeHead(307, { location: target + req.url }); res.end(); }));
    const home = tempDir("flair-3643-home-");
    const run = await finished(spawnCli(["rem", "light"], { cwd: home, env: { ...ambient(), HOME: home, NO_COLOR: "1", FLAIR_URL: url, FLAIR_ADMIN_PASS: "test-pass" }, timeout: 20_000 }));
    expect(run.code, JSON.stringify(run)).toBe(1);
    expect(run.stderr).toContain("HTTP 307: the instance answered with a redirect, which this request does not follow");
    expect(seen).toEqual(["/MemoryMaintenance"]);
  }, 30_000);
});

test("FLAIR_REQUEST_TIMEOUT_MS above 300000 makes a read without a credential stop at a redirect", async () => {
  const seen: string[] = [];
  const target = await serve((req, res) => { req.resume(); seen.push(req.url!); res.end('{"id":"me","peers":[]}'); });
  const url = await serve((req, res) => { req.resume(); res.writeHead(307, { location: target + req.url }); res.end(); });
  const local = async (limit: string) => {
    const home = tempDir("flair-3643-home-");
    const run = await finished(spawnCli(["federation", "reachability", "--json"], { cwd: home, env: { ...ambient(), HOME: home, FLAIR_URL: url, FLAIR_REQUEST_TIMEOUT_MS: limit }, timeout: 20_000 }));
    return (JSON.parse(run.stdout) as { results: Array<{ detail: string }> }).results[0].detail;
  };
  expect(await local("300001")).toBe("HTTP 307: the instance answered with a redirect, which this request does not follow");
  expect(seen).toEqual([]);
  expect(await local("300000")).toStartWith("instance me");
  expect(seen).toEqual(["/FederationInstance", "/FederationPeers"]);
}, 45_000);

test("flair rem light ends with an unknown outcome when the server answers 101", async () => {
  const server = createTcpServer((socket) => { socket.on("error", () => {}).once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n")); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = tempDir("flair-3643-home-");
  const run = await finished(spawnCli(["rem", "light"], { cwd: home, env: { ...ambient(), HOME: home, NO_COLOR: "1", FLAIR_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, timeout: 20_000 }));
  server.close();
  expect({ code: run.code, signal: run.signal }, JSON.stringify(run)).toEqual({ code: 3, signal: null });
  expect(run.stderr).toContain("no final response");
}, 30_000);

describe("which requests are long", () => {
  test("those with a deadline above 300 s, and the default deadline is not above it", async () => {
    const seen: unknown[] = [];
    const fetchImpl = async (_input: string, init: { long?: boolean }) => { seen.push(init.long); return new Response("{}"); };
    for (const deadlineMs of [1, 300_000, 300_001, 3_600_000]) await sendJsonRequest(new URL("http://127.0.0.1:1/x"), "GET", undefined, undefined, true, { deadlineMs, fetchImpl });
    expect(seen).toEqual([false, false, true, true]);
    expect(resolveRequestDeadlineMs(undefined, {})).toBe(FETCH_WAIT_LIMIT_MS);
  });
});

test("without refuseRedirects, only a long request calls a 300 a redirect", async () => {
  const answered = (deadlineMs: number) => sendJsonRequest(new URL("http://127.0.0.1:1/x"), "GET", undefined, undefined, true, { deadlineMs, fetchImpl: async () => new Response("{}", { status: 300 }) });
  await expect(answered(300_000)).rejects.toThrow(/^HTTP 300: \{\}$/);
  await expect(answered(300_001)).rejects.toThrow("HTTP 300: the instance answered with a redirect");
});

test("a long request hands over the status, the headers and the body", async () => {
  const url = await serve((req, res) => { req.resume(); res.writeHead(201, { "x-from": "server" }); res.end("text"); });
  const res = await sendFetch(url, { long: true });
  expect([res.status, res.headers.get("x-from"), await res.text()]).toEqual([201, "server", "text"]);
});

describe("a long request, compared with fetch", () => {
  /** Runs a scenario of long-request-child.mjs and expects that the child ends by itself. */
  async function scenario(name: string, env: Record<string, string> = {}, certDir = ""): Promise<any> {
    const run = await finished(spawn(nodeBin(), [join(HELPERS, "long-request-child.mjs"), DIST, name, certDir], {
      env: { ...ambient(), ...env }, stdio: ["pipe", "pipe", "pipe"], timeout: 20_000,
    }));
    expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: "" });
    return JSON.parse(run.stdout);
  }

  test("a POST, a DELETE with a body and a GET whose connection is dropped give the same answer or message", async () => {
    const rest = await scenario("sameAsFetch");
    for (const [name, { long, fetch }] of Object.entries<any>(rest)) expect(long, name).toEqual(fetch);
    expect(rest["/json"].long).toEqual({ answer: { ok: 1 } });
    expect(rest["/empty"].long).toEqual({ answer: { ok: true } });
    expect(rest["/zero"].long).toEqual({ answer: { ok: true } });
    expect(rest["/reset"].long).toEqual({ answer: { ok: true } });
    expect(rest["/bad"].long.error).toBe("ApiHttpError: HTTP 400: wrong");
    expect(rest["/refused"].long.error).toBe("ApiHttpError: HTTP 500: broken");
    expect(rest["/cut-length"].long.error).toEndWith(`the successful response body could not be read (HTTP 200); ${UNKNOWN}`);
    expect(rest["/cut-chunked"].long.error).toEndWith(`the successful response body could not be read (HTTP 200); ${UNKNOWN}`);
    expect(rest["/drop"].long.error).toEndWith(`no final response; ${UNKNOWN}`);
    expect(rest.credentialsInUrl.long.error).toEndWith(`no final response; ${UNKNOWN}`);
    expect(rest.refused.long).toEqual({ error: "TypeError: fetch failed", connectPhase: true });
    expect(rest.getDropped.long).toEqual({ error: "TypeError: fetch failed", connectPhase: false });
    expect(rest.deleted.long).toEqual({ answer: { method: "DELETE", body: '{"a":1}' } });
    expect([rest["/packed"].long, rest["/packed-bad"].long.error]).toEqual([{ answer: { ok: 2 } }, "ApiHttpError: HTTP 400: wrong"]);
  }, 30_000);

  test("a POST sends the same body and the headers it needs, and reads characters that are split between two parts", async () => {
    const { long, fetch, seen } = await scenario("bodies");
    const body = JSON.stringify({ text: "Grüße ✓ 日本" });
    expect([long, fetch]).toEqual([{ answer: { text: "Grüße ✓" } }, { answer: { text: "Grüße ✓" } }]);
    const same = { body, length: String(Buffer.byteLength(body)), accept: "*/*", type: "application/json", authorization: "Basic eA==", agent: "node" };
    // Only fetch sends sec-fetch-mode, so the second request, with the short deadline, went through it.
    expect(seen).toEqual([{ ...same, encoding: "identity" }, { ...same, encoding: expect.stringContaining("gzip"), mode: "cors" }]);
  }, 30_000);

  test("reaches localhost on either address", async () => {
    // The address that answered, the lookups and the connections.
    expect(await scenario("localhost")).toEqual({
      "listener on 127.0.0.1, ::1 tried first": ["127.0.0.1", 1, 1],
      "listener on 127.0.0.1, 127.0.0.1 tried first": ["127.0.0.1", 1, 1],
      "listener on ::1, ::1 tried first": ["::1", 1, 1],
      "listener on ::1, 127.0.0.1 tried first": ["::1", 1, 1],
    });
  }, 30_000);

  test("accepts a certificate from NODE_EXTRA_CA_CERTS, and refuses it without", async () => {
    const dir = tempDir("flair-3643-tls-");
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore", timeout: 10_000 });
    const [trusted, untrusted] = await Promise.all([scenario("tls", { NODE_EXTRA_CA_CERTS: join(dir, "cert.pem") }, dir), scenario("tls", {}, dir)]);
    expect(trusted).toEqual({ long: { answer: { tls: 1 } }, fetch: { answer: { tls: 1 } } });
    expect(untrusted.long.error).toEndWith(`no final response; ${UNKNOWN}`);
    expect(untrusted.long).toEqual(untrusted.fetch);
  }, 30_000);

  test("does not follow a redirect, and says so", async () => {
    const named = (status: number) => ({ error: `ApiHttpError: HTTP ${status}: the instance answered with a redirect, which this request does not follow`, connectPhase: false });
    expect(await scenario("redirect")).toEqual({ post: named(300), get: named(307), seen: ["POST /300", "GET /307"] });
  }, 30_000);

  test("ends at its deadline, the server sees its connections closed, and no other limit above 10 s was set", async () => {
    const { silent, stall, get, aborted, open, delays } = await scenario("deadline");
    for (const { error } of [silent, stall]) expect(error).toContain("may or may not have taken effect: no complete response within 1800000 ms (FLAIR_REM_REQUEST_TIMEOUT_MS)");
    expect(stall.error).toContain("the instance answered HTTP 200 but its response body did not complete");
    expect(get.error).toStartWith("ApiRequestTimeout: GET /silent");
    expect(aborted).toBe("AbortError");
    expect(open).toBe(0);
    expect(delays).toEqual([1_800_000]);
  }, 30_000);

  test("stops an upload of 4 MiB when the answer comes before the body is sent", async () => {
    const sockets: Socket[] = [];
    let received = 0;
    const peers = await Promise.all(['413 Large\r\ncontent-length: 17\r\n\r\n{"error":"large"}', '200 OK\r\ncontent-length: 8\r\n\r\n{"ok":1}', "204 Empty\r\n\r\n"].map(async (answer) => {
      // Answers the first bytes and reads no more.
      const server = createTcpServer((socket) => {
        sockets.push(socket.on("error", () => {}).on("data", (part) => { received += part.length; }).once("data", () => { socket.pause(); socket.write(`HTTP/1.1 ${answer}`); }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }));
    // The child has ended when this returns, and the peers still hold their connections.
    const answers = await scenario("earlyAnswer", { PEERS: peers.map((server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`).join(" ") });
    expect(answers).toEqual([{ error: "ApiHttpError: HTTP 413: large", connectPhase: false }, { answer: { ok: 1 } }, { answer: { ok: true } }]);
    expect(sockets).toHaveLength(3);
    expect(received).toBeLessThan(4 * 1024 * 1024);
    for (const socket of sockets) socket.destroy();
    for (const server of peers) server.close();
  }, 30_000);

  test("leaves no timer behind when the connection is refused", async () => {
    expect(await scenario("refused")).toEqual({ connectPhase: true, timers: 0 });
  }, 30_000);

  test("does not count the wait for an answer as time to connect, also on a connection used before", async () => {
    expect(await scenario("twoInARow")).toEqual({ answers: [{ answer: "/1" }, { answer: "/2" }], connections: 1 });
  }, 30_000);

  test("reports a connection that does not come up within 10 s as a failed connection", async () => {
    expect(await scenario("connectLimit")).toEqual({ error: "TypeError: fetch failed", connectPhase: true, code: "UND_ERR_CONNECT_TIMEOUT", delays: [1_800_000, 10_000] });
  }, 30_000);

  test("reports a status that Response cannot hold as an unknown outcome", async () => {
    expect((await scenario("statusOutOfRange")).error).toEndWith(`no final response; ${UNKNOWN}`);
  }, 30_000);
});
