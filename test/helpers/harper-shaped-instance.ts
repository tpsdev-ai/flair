/**
 * harper-shaped-instance.ts — a child process the listener proof
 * (src/lib/instance-listener-proof.ts) reads as a Harper instance, for the
 * credential-guard tests of flair#3232: its command line is
 * `<runtime> <dir>/node_modules/harper/dist/bin/harper.js ...`, and it
 * listens on an HTTP port and an ops port, both bound to 127.0.0.1. It is not
 * Harper: it answers every request with `{}` and appends each request's
 * method, path and Authorization scheme to a file the test reads.
 *
 * `startHarperShapedFront` starts the same process as a front for a test's
 * own stub server: its HTTP port relays each request to the stub unchanged and
 * relays the stub's answer back, including a dropped connection or a cut-off
 * body. A test whose subject is not the credential guard points the CLI at the
 * front, so the guard proves the endpoint and the stub's assertions still see
 * every request.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

/** One request the instance received. `scheme` is the Authorization scheme (`Basic`, `TPS-Ed25519`), or "" for none. */
export interface RecordedRequest {
  method: string;
  path: string;
  scheme: string;
}

export interface HarperShapedInstance {
  pid: number;
  httpPort: number;
  opsPort: number;
  requests: () => RecordedRequest[];
  stop: () => Promise<void>;
}

const SCRIPT = `
const http = require("node:http");
const fs = require("node:fs");
const [recordPath, httpPort, opsPort, upstream, opsUpstream] = process.argv.slice(2);
function relay(to, req, res) {
  const target = new URL(to);
  const out = http.request({ host: target.hostname, port: Number(target.port), method: req.method, path: req.url, headers: req.headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
    answer.on("aborted", () => res.destroy());
    answer.on("error", () => res.destroy());
  });
  out.on("error", () => req.socket.destroy());
  req.pipe(out);
}
function server(to) {
  return http.createServer((req, res) => {
    if (to) {
      const scheme = (req.headers.authorization || "").split(" ")[0];
      fs.appendFileSync(recordPath, JSON.stringify({ method: req.method, path: req.url, scheme }) + "\\n");
      relay(to, req, res);
      return;
    }
    req.on("data", () => {});
    req.on("end", () => {
      const scheme = (req.headers.authorization || "").split(" ")[0];
      fs.appendFileSync(recordPath, JSON.stringify({ method: req.method, path: req.url, scheme }) + "\\n");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
}
const a = server(upstream);
const b = server(opsUpstream);
const fail = (err) => { process.stdout.write(JSON.stringify({ error: err.code || String(err) }) + "\\n"); process.exit(3); };
a.once("error", fail);
b.once("error", fail);
a.listen(Number(httpPort), "127.0.0.1", () => {
  b.listen(Number(opsPort), "127.0.0.1", () => {
    process.stdout.write(JSON.stringify({ http: a.address().port, ops: b.address().port }) + "\\n");
  });
});
setTimeout(() => process.exit(0), 120000).unref();
`;

/**
 * Start one instance under `dir`. Ports default to ephemeral ones; a test that
 * needs the ops port at `httpPort - 1` passes both.
 */
export function startHarperShapedInstance(
  dir: string,
  ports: { httpPort?: number; opsPort?: number } = {},
  upstream: string = "",
  opsUpstream: string = "",
): Promise<HarperShapedInstance> {
  const entry = join(dir, "node_modules", "harper", "dist", "bin", "harper.js");
  mkdirSync(join(dir, "node_modules", "harper", "dist", "bin"), { recursive: true });
  writeFileSync(entry, SCRIPT);
  const recordPath = join(dir, "requests.jsonl");
  writeFileSync(recordPath, "");
  const child = spawn(process.execPath, [entry, recordPath, String(ports.httpPort ?? 0), String(ports.opsPort ?? 0), upstream, opsUpstream], {
    stdio: ["ignore", "pipe", "ignore"],
    // Literal so the spawn-budget gate sees a deadline; the script also exits on its own.
    timeout: 120_000,
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the Harper-shaped instance did not report its ports within 15 s"));
    }, 15_000);
    child.stdout!.on("data", (chunk) => {
      out += chunk;
      const line = out.split("\n")[0];
      if (!out.includes("\n")) return;
      clearTimeout(timer);
      const parsed = JSON.parse(line) as { http?: number; ops?: number; error?: string };
      if (parsed.error !== undefined || parsed.http === undefined || parsed.ops === undefined) {
        child.kill("SIGKILL");
        reject(Object.assign(new Error(`the Harper-shaped instance could not listen: ${parsed.error}`), { code: parsed.error }));
        return;
      }
      resolve({
        pid: child.pid!,
        httpPort: parsed.http,
        opsPort: parsed.ops,
        requests: () => existsSync(recordPath)
          ? readFileSync(recordPath, "utf-8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as RecordedRequest)
          : [],
        stop: async () => {
          child.kill("SIGKILL");
          await exited;
        },
      });
    });
  });
}

/** A loopback port nothing listens on right now. */
function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
}

function bindsOn(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

/**
 * Whether no socket holds `port` on any address. Each address is probed: on
 * macOS a 127.0.0.1 bind succeeds beside a wildcard listener on the same port,
 * so a 127.0.0.1 probe alone would miss one.
 */
async function portFreeEverywhere(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "0.0.0.0", "::"]) {
    if (!(await bindsOn(port, host))) return false;
  }
  return true;
}

/** A free HTTP port whose port minus one is free too, on every address: `[http, ops]`. Bounded retries. */
export async function freeAdjacentPortPair(): Promise<[number, number]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await unusedPort();
    if (port <= 1025) continue;
    if (await portFreeEverywhere(port) && await portFreeEverywhere(port - 1)) return [port, port - 1];
  }
  throw new Error("no free adjacent port pair (http, http - 1) in 20 attempts");
}

/**
 * A Harper-shaped front for `upstream` (a test's stub server, `http://127.0.0.1:<port>`),
 * with its ops port at its HTTP port minus one, the layout the CLI derives for
 * a loopback base. `url` is the base URL to give the CLI and `opsUrl` the ops
 * endpoint; the ops port relays to `opsUpstream` when one is given, and
 * otherwise answers `{}`. Bounded retries over free ports; any other start
 * failure is thrown.
 */
export async function startHarperShapedFront(
  dir: string,
  upstream: string,
  opsUpstream: string = "",
): Promise<HarperShapedInstance & { url: string; opsUrl: string }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const [port] = await freeAdjacentPortPair();
    try {
      const front = await startHarperShapedInstance(dir, { httpPort: port, opsPort: port - 1 }, upstream, opsUpstream);
      return { ...front, url: `http://127.0.0.1:${front.httpPort}`, opsUrl: `http://127.0.0.1:${front.opsPort}` };
    } catch (err) {
      if ((err as { code?: string }).code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error("no free adjacent port pair for a Harper-shaped front in 10 attempts");
}

/**
 * Fronts for one test file's stub servers: `front(url)` starts a front for the
 * stub at `url` (in a scratch directory) and returns the base URL to give the
 * CLI; `pair(url, opsUrl)` also relays the front's ops port to `opsUrl` and
 * returns both endpoints; `stopAll()`, called in `afterEach`, stops every
 * front started since.
 */
export function harperShapedFronts(): {
  front: (upstream: string) => Promise<string>;
  pair: (upstream: string, opsUpstream: string) => Promise<{ url: string; opsUrl: string }>;
  stopAll: () => Promise<void>;
} {
  const live: HarperShapedInstance[] = [];
  const pair = async (upstream: string, opsUpstream: string) => {
    const front = await startHarperShapedFront(tempDir("flair-harper-front-"), upstream, opsUpstream);
    live.push(front);
    return { url: front.url, opsUrl: front.opsUrl };
  };
  return {
    front: async (upstream) => (await pair(upstream, "")).url,
    pair,
    stopAll: async () => {
      while (live.length > 0) await live.pop()!.stop();
    },
  };
}
