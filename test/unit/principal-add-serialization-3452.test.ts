/**
 * flair#3452 — competing `principal add` runs for one agent in one keys
 * directory are serialized by the same lock `agent rotate-key` uses, from
 * before key acquisition through registration and cleanup. A successful
 * registration therefore keeps the private key that matches its printed public
 * key, even when another run refuses over the same id.
 *
 * Local path only: explicit ephemeral `--ops-port` / `--port`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const ID = "carol";
const HOME_ID = "home-a";
const OTHER_HOME_ID = "home-b";

type Run = { stdout: string; stderr: string; code: number | null };

function runCli(opsPort: number, httpPort: number, keysDir: string, home: string, env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const args = ["principal", "add", ID, "--ops-port", String(opsPort), "--port", String(httpPort), "--admin-pass", "local-pass-3452", "--admin-user", "admin", "--keys-dir", keysDir];
    const startedAt = Date.now();
    const childEnv = { ...process.env, FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "", FLAIR_OPS_TARGET: "", ...env, HOME: home };
    const child = spawn(nodeBin({ env: childEnv, cwd: home }), [CLI_PATH, ...args], {
      cwd: home,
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

function listen(handler: (body: any, req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = null;
      if (req.method !== "PATCH") {
        try { body = JSON.parse(raw); } catch { body = null; }
      }
      handler(body, req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Ops server for the refusing run: its second search is held until released. */
async function startHeldRefusalOps() {
  let searches = 0;
  let arrive: (() => void) | null = null;
  let release: (() => void) | null = null;
  const rereadArrived = new Promise<void>((resolve) => { arrive = resolve; });
  const rereadRelease = new Promise<void>((resolve) => { release = resolve; });
  const stub = await listen((body, req, res) => {
    if (body?.operation === "sql") return json(res, 200, [{ id: HOME_ID }]);
    if (body?.operation === "search_by_id") {
      searches += 1;
      if (searches === 1) return json(res, 200, [{ id: ID, kind: "agent", originatorInstanceId: HOME_ID }]);
      arrive?.();
      void rereadRelease.then(() => json(res, 200, [{ id: ID, kind: "agent", originatorInstanceId: OTHER_HOME_ID }]));
      return;
    }
    if (body?.operation === "insert") return json(res, 200, { inserted_hashes: [], skipped_hashes: [ID] });
    return json(res, 200, []);
  });
  return { ...stub, rereadArrived, releaseReread: () => release?.() };
}

/** Ops + PATCH server for the successful run: a confirmed skip and a 200 write-back. */
async function startSuccessServers() {
  let arrive: (() => void) | null = null;
  const insertArrived = new Promise<void>((resolve) => { arrive = resolve; });
  const ops = await listen((body, req, res) => {
    if (body?.operation === "sql") return json(res, 200, [{ id: HOME_ID }]);
    if (body?.operation === "search_by_id") return json(res, 200, [{ id: ID, kind: "agent", originatorInstanceId: HOME_ID }]);
    if (body?.operation === "insert") {
      arrive?.();
      return json(res, 200, { inserted_hashes: [], skipped_hashes: [ID] });
    }
    return json(res, 200, []);
  });
  const patch = await listen((body, req, res) => json(res, 200, { ok: true }));
  return { ops, patch, insertArrived };
}

const keyFilesIn = (keysDir: string): string[] => {
  try {
    return readdirSync(keysDir).filter((n) => n === `${ID}.key` || n === `${ID}.pub`).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
};

const printedPublicKey = (stdout: string): string | null => {
  const line = stdout.split("\n").find((l) => l.includes("Public key:"));
  return line ? line.split("Public key:")[1]!.trim() : null;
};

let scratch: string;
const servers: Array<ReturnType<typeof createServer>> = [];

beforeAll(() => {
  ensureCliBuild();
  scratch = mkdtempSync(join(tmpdir(), "flair-3452-serial-"));
}, 120_000);

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("principal add serializes competing adds for one id and keys directory (#3452)", () => {
  test("a successful registration keeps the private key matching its printed public key", async () => {
    const refusing = await startHeldRefusalOps();
    servers.push(refusing.server);
    const success = await startSuccessServers();
    servers.push(success.ops.server, success.patch.server);
    const keysDir = join(scratch, "keys-overlap");
    const first = runCli(refusing.port, success.patch.port, keysDir, scratch);
    await refusing.rereadArrived;
    // The first run holds the lock while its re-read is pending; the second
    // must wait rather than reuse the key the first is about to clean up.
    const second = runCli(success.ops.port, success.patch.port, keysDir, scratch);
    // Without the lock the second run reaches its insert while the first is
    // held; with it, the wait expires and the first finishes before the second
    // can touch the key files.
    await Promise.race([success.insertArrived, new Promise((resolve) => setTimeout(resolve, 600))]);
    refusing.releaseReread();
    const [refused, registered] = await Promise.all([first, second]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("The keypair this run attempted to create was removed.");
    expect(registered.code, `${registered.stdout}\n${registered.stderr}`).toBe(0);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    const seed = new Uint8Array(readFileSync(join(keysDir, `${ID}.key`)));
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64url");
    expect(printedPublicKey(registered.stdout)).toBe(derived);
    expect(readFileSync(join(keysDir, `${ID}.pub`))).toEqual(Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey));
  }, 30_000);

  test("a malformed skip confirmation (a non-string id) keeps both files", async () => {
    const ops = await listen((body, req, res) => {
      if (body?.operation === "sql") return json(res, 200, [{ id: HOME_ID }]);
      if (body?.operation === "search_by_id") return json(res, 200, [{ id: ID, kind: "agent", originatorInstanceId: HOME_ID }]);
      if (body?.operation === "insert") return json(res, 200, { inserted_hashes: [], skipped_hashes: [{ toString: ID }] });
      return json(res, 200, []);
    });
    servers.push(ops.server);
    const patch = await listen((body, req, res) => json(res, 200, { ok: true }));
    servers.push(patch.server);
    const keysDir = join(scratch, "keys-malformed-skip");
    const result = await runCli(ops.port, patch.port, keysDir, scratch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("the registration outcome is uncertain");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 30_000);
});
