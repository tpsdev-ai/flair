/**
 * credential-guard-r3-commands-3232.test.ts — flair#3232 (flair#3238 round 3,
 * item D, R4): the commands whose direct admin-credential sends moved onto
 * src/lib/instance-credential-send.ts this round, except federation watch
 * (which runs sync's code each cycle), each driven through the built CLI
 * against listeners that count every request and its Authorization scheme:
 *
 *   (a) an ambient password (FLAIR_ADMIN_PASS) and a destination the guard
 *       cannot prove: a non-loopback address (skipped, with a warning, on a
 *       host that has none) and a foreign loopback listener. Neither receives
 *       the password (a federation command's own api() reads may reach the
 *       HTTP listener signed; see below), and the command exits 1 naming the
 *       refusal. An agent key is present, so a whole-instance
 *       command that fell back to a signed request would be seen;
 *   (b) an ambient password and a provable local instance (a Harper-shaped
 *       front relaying to counting stubs): the request still carries the
 *       password;
 *   (c) the password given with --admin-pass-file, to the same provable
 *       instance: it carries that password.
 *
 * The ops listener of an (a) case receives no Authorization header of any
 * scheme. On the HTTP listener, backup, export, import and restore send no
 * Authorization header either (R1b-2: no signed request replaces a refused
 * one). A federation command's own REST reads go through api() and may arrive
 * signed, so for those only the password is checked there. federation pair's
 * identity GET (api(), not a site this round moves) checks the same HTTP and
 * ops pair first, so pair's refusal comes from that check.
 *
 * backup takes its ops URL from --ops-target, --port, --url or the configured
 * ops port. Its last case names a foreign ops listener with --ops-target and a
 * provable instance with --url: the first refusal ends the command, so the
 * instance --url's own derivation names receives no request carrying an
 * Authorization header either.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { freeAdjacentPortPair, startHarperShapedFront } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { tempDir } from "../helpers/temp-dir.ts";

interface Seen { method: string; path: string; scheme: string }
interface Listener { port: number; baseUrl: string; requests: Seen[] }

const stops: Array<() => unknown> = [];
afterEach(async () => {
  while (stops.length > 0) await stops.pop()!();
});

const PASS = "stub-pass-r3";
const HUB_PEERS = { peers: [{ id: "flair_2222bbbb", role: "hub", status: "paired", endpoint: "http://127.0.0.1:9", publicKey: "x" }] };
const INSTANCE = { id: "flair_1111aaaa", publicKey: "x" };
/** What a stub answers on each REST route a command reads first; every other route gets `[]`. */
const ROUTES: Record<string, unknown> = {
  "/FederationPeers": HUB_PEERS,
  "/FederationInstance": INSTANCE,
  "/Agent/agent-a": { id: "agent-a", name: "agent-a" },
};

/** A listener that answers every request and records its method, path and Authorization scheme. */
async function listener(host = "127.0.0.1", port = 0): Promise<Listener> {
  const requests: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.on("data", () => {});
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ method: req.method ?? "", path, scheme: (req.headers.authorization ?? "").split(" ")[0] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(path in ROUTES ? ROUTES[path] : []));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const bound = (server.address() as { port: number }).port;
  stops.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: bound, baseUrl: `http://${host}:${bound}`, requests };
}

/** Two listeners on `host`, the ops one on the HTTP port minus one (the derivation several commands use). */
async function listenerPair(host = "127.0.0.1"): Promise<{ http: Listener; ops: Listener }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const [httpPort, opsPort] = await freeAdjacentPortPair();
    try {
      const http = await listener(host, httpPort);
      const ops = await listener(host, opsPort);
      return { http, ops };
    } catch (err) {
      if ((err as { code?: string }).code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error("no free adjacent port pair in 10 attempts");
}

/** A provable local instance: a Harper-shaped front whose HTTP and ops ports relay to two counting stubs. */
async function provable(): Promise<{ url: string; opsUrl: string; http: Listener; ops: Listener }> {
  const http = await listener();
  const ops = await listener();
  const front = await startHarperShapedFront(tempDir("flair-3232-r3-front-"), http.baseUrl, ops.baseUrl);
  stops.push(front.stop);
  return { url: front.url, opsUrl: front.opsUrl, http, ops };
}

function nonLoopbackAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) return a.address;
    }
  }
  return undefined;
}
const LAN = nonLoopbackAddress();
if (LAN === undefined) {
  console.warn("credential-guard-r3-commands-3232: SKIPPING the non-loopback destination cases: this host has no non-loopback IPv4 address to bind a listener on.");
}

/** A scratch HOME with agent-a's key, an admin-pass file, an export file and a restore archive with its sidecar. */
function home(): string {
  const dir = tempDir("flair-3232-r3-home-");
  mkdirSync(join(dir, ".flair", "keys"), { recursive: true });
  writeFileSync(join(dir, ".flair", "keys", "agent-a.key"), randomBytes(32), { mode: 0o600 });
  writeFileSync(join(dir, "admin-pass"), `${PASS}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "export.json"), JSON.stringify({ type: "agent-export", agent: { id: "imported-a" }, souls: [], memories: [] }));
  const archive = Buffer.from(JSON.stringify({
    version: 1, createdAt: "2026-12-01T00:00:00.000Z", source: "http://source.invalid",
    agents: [{ id: "agent-a", name: "agent-a" }], souls: [], memories: [{ id: "m1", agentId: "agent-a", content: "note", durability: "persistent" }],
  }));
  writeFileSync(join(dir, "archive.json"), archive);
  writeFileSync(join(dir, "archive.json.sha256"), `${createHash("sha256").update(archive).digest("hex")}  archive.json\n`);
  return dir;
}

const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const CHILD_DEADLINE_MS = 30_000;
const STRIPPED = /^(FLAIR_|HDB_|HARPER_|FABRIC_)|^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i;

function runCli(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !STRIPPED.test(key)) childEnv[key] = value;
    }
    Object.assign(childEnv, { NO_COLOR: "1" }, env);
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
      cwd: env.HOME,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      // Literal so the spawn-budget gate sees a deadline (flair#1807).
      timeout: 30_000,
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

const REFUSED = "refusing to send the admin credential to";
const withAuth = (requests: Seen[]): Seen[] => requests.filter((r) => r.scheme !== "");

/**
 * One command: its arguments for an HTTP and an ops endpoint (`dir` is the
 * scratch HOME), and which stub's first request the test checks for the Basic
 * credential (the stub that the moved sends reach).
 */
interface Case {
  name: string;
  args: (dir: string, httpUrl: string, opsUrl: string) => string[];
  /** Environment beyond HOME and the credential, given the HTTP endpoint. */
  env?: (httpUrl: string) => Record<string, string>;
  first: "http" | "ops";
}

const CASES: Case[] = [
  { name: "backup", first: "ops", args: (dir, http, ops) => ["backup", "--url", http, "--ops-target", ops, "--output", join(dir, "out.json")] },
  { name: "export", first: "http", args: (dir, http) => ["export", "agent-a", "--url", http, "--output", join(dir, "agent-a.json")] },
  // flair#3489 slice 2b-i: import's first credentialed request is the prepare
  // command on the HTTP endpoint; the ops endpoint stays the guard's pair.
  { name: "import", first: "http", args: (dir, http, ops) => ["import", join(dir, "export.json"), "--url", http, "--ops-target", ops, "--keys-dir", join(dir, "import-keys")] },
  { name: "restore", first: "http", args: (dir, http) => ["restore", join(dir, "archive.json"), "--url", http] },
  { name: "federation sync", first: "ops", args: (_dir, _http, ops) => ["federation", "sync", "--ops-target", ops], env: (http) => ({ FLAIR_URL: http, FLAIR_AGENT_ID: "agent-a" }) },
  { name: "federation token", first: "ops", args: (_dir, _http, ops) => ["federation", "token", "--ops-target", ops], env: (http) => ({ FLAIR_URL: http }) },
  { name: "federation pair", first: "ops", args: (_dir, _http, ops) => ["federation", "pair", "http://127.0.0.1:9", "--token", "tok-r3", "--ops-target", ops], env: (http) => ({ FLAIR_URL: http, FLAIR_AGENT_ID: "agent-a" }) },
  { name: "federation instance list", first: "ops", args: (_dir, _http, ops) => ["federation", "instance", "list", "--ops-target", ops], env: (http) => ({ FLAIR_URL: http }) },
  { name: "federation instance prune", first: "ops", args: (_dir, _http, ops) => ["federation", "instance", "prune", "--ops-target", ops], env: (http) => ({ FLAIR_URL: http }) },
];

for (const c of CASES) {
  describe(`${c.name}: direct admin-credential sends through the helper`, () => {
    test.skipIf(!LAN)("(a) an ambient password to a non-loopback destination: no request carries it, and the command exits 1 naming the refusal", async () => {
      ensureCliBuild();
      const { http, ops } = await listenerPair(LAN!);
      const dir = home();
      const result = await runCli(c.args(dir, http.baseUrl, ops.baseUrl), { HOME: dir, FLAIR_ADMIN_PASS: PASS, ...(c.env?.(http.baseUrl) ?? {}) });
      const detail = JSON.stringify({ result, http: http.requests, ops: ops.requests });
      expect(result.code, detail).toBe(1);
      expect(result.stderr, detail).toContain(REFUSED);
      expect(withAuth(ops.requests), detail).toEqual([]);
      expect(withAuth(http.requests).filter((r) => r.scheme === "Basic"), detail).toEqual([]);
      if (!c.name.startsWith("federation")) expect(withAuth(http.requests), detail).toEqual([]);
    }, 40_000);

    test("(a) an ambient password to a foreign loopback listener: no request carries it, and the command exits 1 naming the refusal", async () => {
      ensureCliBuild();
      const { http, ops } = await listenerPair();
      const dir = home();
      const result = await runCli(c.args(dir, http.baseUrl, ops.baseUrl), { HOME: dir, FLAIR_ADMIN_PASS: PASS, ...(c.env?.(http.baseUrl) ?? {}) });
      const detail = JSON.stringify({ result, http: http.requests, ops: ops.requests });
      expect(result.code, detail).toBe(1);
      expect(result.stderr, detail).toContain(REFUSED);
      expect(withAuth(ops.requests), detail).toEqual([]);
      expect(withAuth(http.requests).filter((r) => r.scheme === "Basic"), detail).toEqual([]);
      if (!c.name.startsWith("federation")) expect(withAuth(http.requests), detail).toEqual([]);
    }, 40_000);

    test("(b) an ambient password to a provable local instance is still sent", async () => {
      ensureCliBuild();
      const instance = await provable();
      const dir = home();
      const result = await runCli(c.args(dir, instance.url, instance.opsUrl), { HOME: dir, FLAIR_ADMIN_PASS: PASS, ...(c.env?.(instance.url) ?? {}) });
      const detail = JSON.stringify({ result, http: instance.http.requests, ops: instance.ops.requests });
      const reached = c.first === "ops" ? instance.ops.requests : instance.http.requests;
      expect(reached.length, detail).toBeGreaterThan(0);
      expect(reached[0].scheme, detail).toBe("Basic");
      expect(result.stderr, detail).not.toContain(REFUSED);
    }, 40_000);

    test("(c) the password given with --admin-pass-file reaches a provable local instance", async () => {
      ensureCliBuild();
      const instance = await provable();
      const dir = home();
      const result = await runCli([...c.args(dir, instance.url, instance.opsUrl), "--admin-pass-file", join(dir, "admin-pass")], { HOME: dir, ...(c.env?.(instance.url) ?? {}) });
      const detail = JSON.stringify({ result, http: instance.http.requests, ops: instance.ops.requests });
      const reached = c.first === "ops" ? instance.ops.requests : instance.http.requests;
      expect(reached.length, detail).toBeGreaterThan(0);
      expect(reached[0].scheme, detail).toBe("Basic");
      expect(result.stderr, detail).not.toContain(REFUSED);
    }, 40_000);
  });
}

describe("backup: the first refusal ends the command (R1a)", () => {
  test("--ops-target naming a foreign listener: the provable instance --url names receives no request carrying an Authorization header either", async () => {
    ensureCliBuild();
    const instance = await provable();
    const foreignOps = await listener();
    const dir = home();
    const result = await runCli(["backup", "--url", instance.url, "--ops-target", foreignOps.baseUrl, "--output", join(dir, "out.json")], { HOME: dir, FLAIR_ADMIN_PASS: PASS });
    const detail = JSON.stringify({ result, http: instance.http.requests, ops: instance.ops.requests, foreignOps: foreignOps.requests });
    expect(result.code, detail).toBe(1);
    expect(result.stderr, detail).toContain(REFUSED);
    expect(withAuth(foreignOps.requests), detail).toEqual([]);
    expect(withAuth(instance.ops.requests), detail).toEqual([]);
    expect(withAuth(instance.http.requests), detail).toEqual([]);
  }, 40_000);
});
