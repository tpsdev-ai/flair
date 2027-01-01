// rem-port-3669.test.ts — flair#3669.
//
// `flair rem light|rapid|restorative|promote|reject` accept `--port`, and their
// API calls ignored it; `candidates` could take the operations port recorded for another HTTP
// port. The cases here run the built CLI against stand-in instances,
// each an HTTP stub and an ops stub behind a Harper-shaped front, so the
// requests land where the test can see them: what arrived at the instance
// `--port` names, and, where there is a second one, at the configured one.

import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childOverranDeadline } from "../helpers/child-deadline.js";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const AGENT_ID = "agent-a";
const ADMIN_PASS = "fixture-admin-pass";
const fronts = harperShapedFronts();
const stubs: Stub[] = [];
const homes: string[] = [];

afterEach(async () => {
  await fronts.stopAll();
  while (stubs.length > 0) await stubs.pop()!.close();
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

/** One request a stub received. `hasAuth` records that an Authorization header was there, never its value. */
interface Seen {
  method: string;
  path: string;
  hasAuth: boolean;
}

interface Stub {
  url: string;
  port: number;
  seen: Seen[];
  close: () => Promise<void>;
}

/** The answer a stub gives; the default is `{}` for every route. A `Refusal` is sent with its status, a `Redirect` as a 307 to its base URL. */
type Answer = (request: Seen) => unknown;
class Refusal {
  constructor(readonly status: number) {}
}
class Redirect {
  constructor(readonly base: string) {}
}

function startStub(answer?: Answer): Promise<Stub> {
  const seen: Seen[] = [];
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        const method = req.method ?? "";
        const path = req.url ?? "";
        const request = { method, path, hasAuth: req.headers.authorization !== undefined };
        seen.push(request);
        const body = answer?.(request) ?? {};
        if (body instanceof Redirect) {
          res.writeHead(307, { Location: `${body.base}${path}` });
          res.end();
          return;
        }
        res.writeHead(body instanceof Refusal ? body.status : 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body instanceof Refusal ? { error: "authentication required" } : body));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      const stub: Stub = {
        url: `http://127.0.0.1:${port}`,
        port,
        seen,
        close: () => new Promise<void>((r) => server.close(() => r())),
      };
      stubs.push(stub);
      resolve(stub);
    });
  });
}

interface StandIn {
  http: Stub;
  ops: Stub;
  /** The base URL to give the CLI; its ops port is its HTTP port minus one. */
  url: string;
  httpPort: number;
  opsPort: number;
}

const PROMOTE_ANSWER = { memoryId: "memory-1", reviewerId: AGENT_ID };
const CANDIDATE_ROW = { id: "c-1", agentId: AGENT_ID, status: "pending", claim: "a claim" };

/** The default answer: a pending candidate for a decision read, a promoted memory for promote, no rows for a search on the ops port, `{}` otherwise. */
const defaultAnswer: Answer = ({ method, path }) => {
  if (method === "GET" && path.startsWith("/MemoryCandidate/")) return CANDIDATE_ROW;
  if (path === "/PromoteMemoryCandidate") return PROMOTE_ANSWER;
  if (method === "POST" && path === "/") return [];
  return {};
};

/** An instance whose HTTP and ops ports are adjacent, each relaying to a stub that records what it got. */
async function startInstance(answer: Answer = defaultAnswer): Promise<StandIn> {
  const http = await startStub(answer);
  const ops = await startStub(answer);
  const front = await fronts.pair(http.url, ops.url);
  const httpPort = Number(new URL(front.url).port);
  return { http, ops, url: front.url, httpPort, opsPort: httpPort - 1 };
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

/**
 * A temp HOME whose ~/.flair/config.yaml records `port` (and `opsPort`, when given), with an agent key.
 * `config` takes the place of that file's text.
 */
function makeHome(port: number, opsPort?: number, config?: string): { home: string; keys: string } {
  const home = mkdtempSync(join(tmpdir(), "flair-3669-home-"));
  homes.push(home);
  const dir = join(home, ".flair");
  const keys = join(home, "keys");
  mkdirSync(dir, { recursive: true });
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(dir, "config.yaml"), config ?? `port: ${port}\n${opsPort === undefined ? "" : `opsPort: ${opsPort}\n`}`);
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf-8"));
  writeFileSync(join(dir, ".version-check-cache.json"), JSON.stringify({ latest: String(pkg.version), checkedAt: Date.now() }));
  writeFileSync(join(keys, `${AGENT_ID}.key`), Buffer.alloc(32, 7), { mode: 0o600 });
  return { home, keys };
}

/** The child's environment: the scratch HOME and key dir, and no address variable unless `extra` names one. */
function baseEnv(home: string, keys: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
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
  env.NO_COLOR = "1";
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** The method and path of every request a stub received, in arrival order. */
function pathsOf(stub: Stub): string[] {
  return stub.seen.map((s) => `${s.method} ${s.path}`);
}

beforeAll(() => {
  ensureCliBuild();
}, 120_000);

/** A command of the five that talk to the HTTP port, with the requests it must make there. */
interface HttpCase {
  name: string;
  args: string[];
  requests: string[];
}

const HTTP_CASES: HttpCase[] = [
  {
    name: "rem light",
    args: ["rem", "light", "--agent", AGENT_ID],
    requests: ["POST /MemoryMaintenance", "POST /ConsolidateMemories"],
  },
  {
    name: "rem rapid",
    args: ["rem", "rapid", "--agent", AGENT_ID],
    requests: ["POST /ReflectMemories"],
  },
  {
    name: "rem rapid --prompt-only",
    args: ["rem", "rapid", "--agent", AGENT_ID, "--prompt-only"],
    requests: ["POST /ReflectMemories"],
  },
  {
    name: "rem restorative",
    args: ["rem", "restorative", "--agent", AGENT_ID],
    requests: ["POST /MemoryMaintenance", "POST /ConsolidateMemories", "POST /ReflectMemories"],
  },
  {
    name: "rem promote",
    args: ["rem", "promote", "c-1", "--rationale", "because", "--to", "memory"],
    requests: ["POST /PromoteMemoryCandidate"],
  },
  {
    name: "rem reject",
    args: ["rem", "reject", "c-1", "--reason", "because"],
    requests: ["GET /MemoryCandidate/c-1", "PATCH /MemoryCandidate/c-1"],
  },
];

describe("flair#3669 — rem uses the port that --port names", () => {
  for (const c of HTTP_CASES) {
    it(`${c.name} with --port sends every request to that instance, none to the configured one`, async () => {
      const first = await startInstance();
      const second = await startInstance();
      const { home, keys } = makeHome(first.httpPort);
      const { stderr } = await runCli(
        [...c.args, "--port", String(second.httpPort)],
        baseEnv(home, keys),
        `${c.name} with --port`,
      );
      expect(pathsOf(second.http), `${c.name} stderr: ${stderr}`).toEqual(c.requests);
      expect(pathsOf(first.http)).toEqual([]);
      expect(pathsOf(first.ops)).toEqual([]);
    }, 60_000);

    it(`${c.name} with --port sends nothing to the instance that FLAIR_URL and FLAIR_TARGET name either`, async () => {
      const first = await startInstance();
      const second = await startInstance();
      const { home, keys } = makeHome(first.httpPort);
      await runCli(
        [...c.args, "--port", String(second.httpPort)],
        baseEnv(home, keys, { FLAIR_URL: first.url, FLAIR_TARGET: first.url }),
        `${c.name} with --port over FLAIR_URL and FLAIR_TARGET`,
      );
      expect(pathsOf(second.http)).toEqual(c.requests);
      expect(pathsOf(first.http)).toEqual([]);
      expect(pathsOf(first.ops)).toEqual([]);
    }, 60_000);

    it(`${c.name} without --port sends every request to the configured instance`, async () => {
      const first = await startInstance();
      const second = await startInstance();
      const { home, keys } = makeHome(first.httpPort);
      await runCli(c.args, baseEnv(home, keys), `${c.name} without --port`);
      expect(pathsOf(first.http)).toEqual(c.requests);
      expect(pathsOf(second.http)).toEqual([]);
      expect(pathsOf(second.ops)).toEqual([]);
    }, 60_000);
  }

  for (const c of HTTP_CASES) {
    c.requests.forEach((redirected, index) => {
      it(`${c.name} with --port does not follow a redirect of ${redirected}`, async () => {
        const elsewhere = await startStub(defaultAnswer);
        const second = await startInstance((request) =>
          `${request.method} ${request.path}` === redirected ? new Redirect(elsewhere.url) : defaultAnswer(request));
        const { home, keys } = makeHome(second.httpPort);
        const { code, stderr } = await runCli(
          [...c.args, "--port", String(second.httpPort)],
          // With a deadline this short every request uses the ordinary fetch, which follows a redirect unless told not to.
          baseEnv(home, keys, { FLAIR_AGENT_ID: AGENT_ID, FLAIR_REM_REQUEST_TIMEOUT_MS: "10000", FLAIR_REQUEST_TIMEOUT_MS: "10000" }),
          `${c.name} with --port and a redirect of ${redirected}`,
        );
        expect(pathsOf(elsewhere), `${c.name} stderr: ${stderr}`).toEqual([]);
        expect(pathsOf(second.http)).toEqual(c.requests.slice(0, index + 1));
        expect(code, stderr).toBe(1);
      }, 60_000);
    });
  }

  it("rem reject with --port sends the signed read and the signed decision to that instance too", async () => {
    const signedOnly: Answer = (request) => (request.hasAuth ? defaultAnswer(request) : new Refusal(403));
    const first = await startInstance(signedOnly);
    const second = await startInstance(signedOnly);
    const { home, keys } = makeHome(first.httpPort);
    // The command signs a refused read with a key it finds here, whatever FLAIR_KEY_DIR says.
    mkdirSync(join(home, ".flair", "keys"));
    writeFileSync(join(home, ".flair", "keys", `${AGENT_ID}.key`), Buffer.alloc(32, 7), { mode: 0o600 });
    const { code, stderr } = await runCli(
      ["rem", "reject", "c-1", "--reason", "because", "--port", String(second.httpPort)],
      baseEnv(home, keys, { FLAIR_URL: first.url, FLAIR_TARGET: first.url }),
      "rem reject with --port and a read that has to be signed",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(second.http)).toEqual(["GET /MemoryCandidate/c-1", "GET /MemoryCandidate/c-1", "PATCH /MemoryCandidate/c-1"]);
    expect(second.http.seen.map((request) => request.hasAuth)).toEqual([false, true, true]);
    expect(pathsOf(first.http)).toEqual([]);
    expect(pathsOf(first.ops)).toEqual([]);
  }, 60_000);

  it("rem light with a --port that is not a number sends to the configured instance", async () => {
    const first = await startInstance();
    const { home, keys } = makeHome(first.httpPort);
    await runCli(["rem", "light", "--agent", AGENT_ID, "--port", "not-a-port"], baseEnv(home, keys), "rem light with a non-numeric --port");
    expect(pathsOf(first.http)).toEqual(["POST /MemoryMaintenance", "POST /ConsolidateMemories"]);
  }, 60_000);
});

describe("flair#3669 — rem candidates takes the instance's operations port", () => {
  const candidateArgs = ["rem", "candidates", "--agent", AGENT_ID, "--admin-pass", ADMIN_PASS];

  it("with --port the request goes to that instance's operations port, not the configured one", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const { home, keys } = makeHome(first.httpPort, first.opsPort);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(second.httpPort)],
      baseEnv(home, keys),
      "rem candidates with --port",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(second.ops), `rem candidates stderr: ${stderr}`).toEqual(["POST /"]);
    expect(second.ops.seen[0].hasAuth).toBe(true);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
    expect(pathsOf(second.http)).toEqual([]);
  }, 60_000);

  it("with --port and FLAIR_URL naming the other instance it still asks the --port instance", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const { home, keys } = makeHome(first.httpPort);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(second.httpPort)],
      baseEnv(home, keys, { FLAIR_URL: first.url }),
      "rem candidates with --port over FLAIR_URL",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(second.ops)).toEqual(["POST /"]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  it("with --ops-port the request goes to that port", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const named = await startStub(defaultAnswer);
    const { home, keys } = makeHome(first.httpPort, first.opsPort);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(second.httpPort), "--ops-port", String(named.port)],
      baseEnv(home, keys),
      "rem candidates with --ops-port",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(named)).toEqual(["POST /"]);
    expect(pathsOf(second.ops)).toEqual([]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  it("with FLAIR_OPS_PORT the request goes to that port", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const named = await startStub(defaultAnswer);
    const { home, keys } = makeHome(first.httpPort, first.opsPort);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(second.httpPort)],
      baseEnv(home, keys, { FLAIR_OPS_PORT: String(named.port) }),
      "rem candidates with FLAIR_OPS_PORT",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(named)).toEqual(["POST /"]);
    expect(pathsOf(second.ops)).toEqual([]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  it("with the configured --port the request goes to the operations port recorded with it, not to the port below", async () => {
    const first = await startInstance();
    const recorded = await startStub(defaultAnswer);
    const { home, keys } = makeHome(first.httpPort, recorded.port);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(first.httpPort)],
      baseEnv(home, keys),
      "rem candidates with the configured --port",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(recorded)).toEqual(["POST /"]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  it("with the configured --port in a config file written on one line, the request goes to the operations port recorded there", async () => {
    const first = await startInstance();
    const recorded = await startStub(defaultAnswer);
    const { home, keys } = makeHome(0, undefined, `{port: ${first.httpPort}, opsPort: ${recorded.port}}\n`);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(first.httpPort)],
      baseEnv(home, keys),
      "rem candidates with a config file on one line",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(recorded)).toEqual(["POST /"]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  for (const start of [0, 1]) {
    it(`with a config file that is replaced after every read, the operations port of another record is never used (${start === 0 ? "the other record first" : "this record first"})`, async () => {
      const first = await startInstance();
      const second = await startInstance();
      const recorded = await startStub(defaultAnswer);
      const { home, keys } = makeHome(first.httpPort, first.opsPort);
      const config = join(home, ".flair", "config.yaml");
      const records = [`port: ${first.httpPort}\nopsPort: ${first.opsPort}\n`, `port: ${second.httpPort}\nopsPort: ${recorded.port}\n`];
      writeFileSync(config, records[start]);
      const preload = join(home, "replace-config.cjs");
      writeFileSync(preload, `
        const fs = require("node:fs");
        const { syncBuiltinESMExports } = require("node:module");
        const read = fs.readFileSync;
        const records = ${JSON.stringify(records)};
        let next = ${1 - start};
        fs.readFileSync = function (path, ...rest) {
          const answer = read.call(this, path, ...rest);
          if (String(path) === ${JSON.stringify(config)}) { fs.writeFileSync(path, records[next]); next = 1 - next; fs.appendFileSync(path + ".reads", "x"); }
          return answer;
        };
        syncBuiltinESMExports();
      `);
      const { code, stderr } = await runCli(
        [...candidateArgs, "--port", String(second.httpPort)],
        baseEnv(home, keys, { NODE_OPTIONS: `--require=${preload}` }),
        "rem candidates with a config file that changes",
      );
      expect(code, stderr).toBe(0);
      expect(readFileSync(`${config}.reads`, "utf-8").length).toBeGreaterThan(0);
      expect(pathsOf(first.ops)).toEqual([]);
      expect([...pathsOf(second.ops), ...pathsOf(recorded)]).toEqual(["POST /"]);
    }, 60_000);
  }

  it("with FLAIR_OPS_TARGET set it still asks the --port instance, on this machine", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const { home, keys } = makeHome(first.httpPort, first.opsPort);
    const { code, stderr } = await runCli(
      [...candidateArgs, "--port", String(second.httpPort)],
      baseEnv(home, keys, { FLAIR_OPS_TARGET: first.url }),
      "rem candidates with --port over FLAIR_OPS_TARGET",
    );
    expect(code, stderr).toBe(0);
    expect(pathsOf(second.ops)).toEqual(["POST /"]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(first.http)).toEqual([]);
  }, 60_000);

  it("without --port and with FLAIR_URL naming another instance, the request goes to the configured operations port as before", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const recorded = await startStub(defaultAnswer);
    const { home, keys } = makeHome(first.httpPort, recorded.port);
    const { code, stderr } = await runCli(candidateArgs, baseEnv(home, keys, { FLAIR_URL: second.url }), "rem candidates with FLAIR_URL");
    expect(code, stderr).toBe(0);
    expect(pathsOf(recorded)).toEqual(["POST /"]);
    expect(pathsOf(first.ops)).toEqual([]);
    expect(pathsOf(second.ops)).toEqual([]);
  }, 60_000);

  it("without --port the request goes to the configured operations port", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const { home, keys } = makeHome(first.httpPort, first.opsPort);
    const { code, stderr } = await runCli(candidateArgs, baseEnv(home, keys), "rem candidates without --port");
    expect(code, stderr).toBe(0);
    expect(pathsOf(first.ops)).toEqual(["POST /"]);
    expect(pathsOf(second.ops)).toEqual([]);
    expect(pathsOf(second.http)).toEqual([]);
  }, 60_000);

  it("without --port and with a malformed opsPort in the config file, the configured instance is still asked", async () => {
    const first = await startInstance();
    const { home, keys } = makeHome(0, undefined, `port: ${first.httpPort}\nopsPort: {toString: 25001}\n`);
    const { code, stderr } = await runCli(candidateArgs, baseEnv(home, keys), "rem candidates with a malformed opsPort");
    expect(code, stderr).toBe(0);
    expect(pathsOf(first.ops)).toEqual(["POST /"]);
    const promoteArgs = ["rem", "promote", "c-1", "--rationale", "because", "--to", "memory"];
    await runCli(promoteArgs, baseEnv(home, keys), "rem promote with a malformed opsPort");
    expect(pathsOf(first.http)).toEqual(["POST /PromoteMemoryCandidate"]);
  }, 60_000);
});

describe("flair#3669 — rem promote with an answer that names no memory", () => {
  const promoteArgs = ["rem", "promote", "c-1", "--rationale", "because", "--to", "memory"];
  for (const typed of [false, true]) {
    it(`${typed ? "with" : "without"} --port: exits 1, prints no success, and says how to check the candidate's status`, async () => {
      const first = await startInstance(() => ({}));
      const second = await startInstance(() => ({}));
      const { home, keys } = makeHome(first.httpPort, first.opsPort);
      const { code, stdout, stderr } = await runCli(
        typed ? [...promoteArgs, "--port", String(second.httpPort)] : promoteArgs,
        baseEnv(home, keys),
        "rem promote without a memoryId",
      );
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("the server's answer named no memory");
      const [asked, other] = typed ? [second, first] : [first, second];
      expect(pathsOf(asked.http)).toEqual(["POST /PromoteMemoryCandidate"]);
      expect(pathsOf(other.http)).toEqual([]);
      // The command in the message, with its places filled in, asks the instance that handled the promotion.
      const command = /flair (rem candidates .*)$/m.exec(stderr)?.[1] ?? "";
      const filled = command.replace("<id>", AGENT_ID).replace("<pending|promoted>", "pending").replace("<ops-port>", String(asked.opsPort));
      expect(filled).not.toContain("<");
      await runCli([...filled.split(" "), "--admin-pass", ADMIN_PASS], baseEnv(home, keys), "the command that the message names");
      expect(pathsOf(asked.ops)).toEqual(["POST /"]);
      expect(pathsOf(other.ops)).toEqual([]);
    }, 60_000);
  }

  it("with --port and a memory in the answer it exits 0 and names that memory", async () => {
    const first = await startInstance();
    const second = await startInstance();
    const { home, keys } = makeHome(first.httpPort);
    const { code, stdout, stderr } = await runCli([...promoteArgs, "--port", String(second.httpPort)], baseEnv(home, keys), "rem promote with --port");
    expect(code, stderr).toBe(0);
    expect(stdout).toContain("Wrote Memory memory-1");
  }, 60_000);
});
