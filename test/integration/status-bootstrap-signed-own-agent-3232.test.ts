/**
 * status-bootstrap-signed-own-agent-3232.test.ts — flair#3232 (flair#3238
 * round 3, item A): after its admin password is refused, `flair status deep
 * --bootstrap` measures only the signing agent's own bootstrap, against a
 * real Harper with two agents.
 *
 * Agent A's key is in the scratch HOME; agent B has memories but no key there.
 * The CLI reaches Harper through a relay bound to this host's non-loopback
 * address, so the ambient FLAIR_ADMIN_PASS is refused (credential_destination_
 * refused) and the signed path runs. The relay records every request's path,
 * Authorization scheme and, for /BootstrapMemories, the agentId it asks for.
 *
 * Expected: A is measured; B is reported "not measured: needs admin
 * credentials (signed as A)"; no request carries the password; and no
 * /BootstrapMemories request asks for B (a signature of A's answers only for
 * A's own records). A host with no non-loopback IPv4 address skips, with a
 * warning.
 *
 * flair#3238 round 4: with no pinned agent, and a key file that does not load
 * and a key of an agent Harper does not know sorting before A's, the bootstrap
 * is signed with the key that signed /HealthDetail (A's).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime.js";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI = join(import.meta.dirname, "..", "..", "dist", "cli.js");
const CHILD_DEADLINE_MS = 30_000;
const A = "r3-own-a";
const B = "r3-other-b";
const STRIPPED = /^(FLAIR_|HDB_|HARPER_|FABRIC_)|^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i;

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
  console.warn("status-bootstrap-signed-own-agent-3232: SKIPPING: this host has no non-loopback IPv4 address to bind the relay on.");
}

interface Seen { method: string; path: string; scheme: string; agentId?: string }

let harper: HarperInstance | undefined;
let relay: Server | undefined;
let relayUrl = "";
/** Agent A's raw Ed25519 seed; each test writes it into its own scratch HOME. */
let seed: Buffer;
let home = "";
/** The Node runtime, resolved once before Harper starts (its probe has a 2 s deadline). */
let node = "";
const seen: Seen[] = [];

async function ops(body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${harper!.opsURL.replace(/\/$/, "")}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper!.admin.username}:${harper!.admin.password}`) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ops ${String(body.operation)} failed (${res.status}): ${await res.text()}`);
  return res.json().catch(() => null);
}

/** Relay every request to Harper's HTTP port, recording what it carried. */
function relayHandler(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
    const entry: Seen = { method: req.method ?? "", path, scheme: (req.headers.authorization ?? "").split(" ")[0] };
    if (path === "/BootstrapMemories") {
      try { entry.agentId = JSON.parse(body.toString("utf8")).agentId; } catch { entry.agentId = "<unparsed>"; }
    }
    seen.push(entry);
    try {
      const headers: Record<string, string> = {};
      for (const name of ["authorization", "content-type", "accept"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      const upstream = await fetch(`${harper!.httpURL.replace(/\/$/, "")}${req.url ?? "/"}`, {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(text);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`relay: ${(err as Error).message}`);
    }
  });
}

function runCli(args: string[], envOverride: Record<string, string | undefined> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !STRIPPED.test(key)) env[key] = value;
    }
    Object.assign(env, { HOME: home, NO_COLOR: "1", FLAIR_URL: relayUrl, FLAIR_AGENT_ID: A, FLAIR_ADMIN_PASS: harper!.admin.password });
    for (const [key, value] of Object.entries(envOverride)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const child = spawn(node, [CLI, ...args], {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000, // literal so the spawn-budget gate reads a child deadline
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        reject(new Error(`flair ${args.join(" ")} was killed by ${signal} at the ${CHILD_DEADLINE_MS}ms deadline. stdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(!LAN)("status deep --bootstrap signed as one agent, real Harper with two agents", () => {
  // tempDir removes its directories after each test, so each test gets its own HOME.
  beforeEach(() => {
    home = tempDir("flair-3232-r3-status-home-");
    mkdirSync(join(home, ".flair", "keys"), { recursive: true });
    writeFileSync(join(home, ".flair", "keys", `${A}.key`), seed, { mode: 0o600 });
  });

  beforeAll(async () => {
    ensureCliBuild();
    node = nodeBin();
    harper = await startHarper();
    seed = randomBytes(32);
    const now = new Date().toISOString();
    const otherKey = nacl.sign.keyPair().publicKey;
    await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: [
        { id: A, name: A, role: "agent", publicKey: Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64url"), createdAt: now },
        { id: B, name: B, role: "agent", publicKey: Buffer.from(otherKey).toString("base64url"), createdAt: now },
      ],
    });
    const memory = (agentId: string, content: string) => ({
      id: randomUUID(), agentId, content, contentHash: randomUUID(), durability: "persistent", visibility: "private", archived: false, createdAt: now,
    });
    await ops({ operation: "insert", database: "flair", table: "Memory", records: [memory(A, "agent A's own note"), memory(B, "agent B's private note"), memory(B, "another of B's notes")] });
    relay = createServer(relayHandler);
    await new Promise<void>((resolve, reject) => {
      relay!.once("error", reject);
      relay!.listen(0, LAN!, resolve);
    });
    relayUrl = `http://${LAN}:${(relay.address() as { port: number }).port}`;
  }, 240_000);

  afterAll(async () => {
    if (relay) {
      relay.closeAllConnections();
      await new Promise<void>((resolve) => relay!.close(() => resolve()));
    }
    if (harper) await stopHarper(harper);
  }, HARPER_STOP_BUDGET_MS);

  test("--json: A is measured, B is reported not measured, no password is sent and nothing asks for B's bootstrap", async () => {
    seen.length = 0;
    const result = await runCli(["status", "deep", "--bootstrap", "--json"]);
    const detail = JSON.stringify({ code: result.code, stdout: result.stdout.slice(0, 4000), stderr: result.stderr, seen });
    expect(result.code, detail).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(Object.keys(out.bootstrapBytes ?? {}), detail).toEqual([A]);
    expect(out.bootstrapBytes[A].error, detail).toBeUndefined();
    expect(out.bootstrapBytes[A].bytes, detail).toBeGreaterThan(0);
    expect(out.bootstrapNotMeasured, detail).toEqual({ [B]: `not measured: needs admin credentials (signed as ${A})` });
    expect(seen.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(seen.filter((r) => r.path === "/BootstrapMemories"), detail).toEqual([{ method: "POST", path: "/BootstrapMemories", scheme: "TPS-Ed25519", agentId: A }]);
    expect(result.stdout + result.stderr, detail).not.toContain(harper!.admin.password);
  }, 60_000);

  test("the human view says once, before B's not-measured row, that it is limited to A's own bootstrap", async () => {
    seen.length = 0;
    const result = await runCli(["status", "deep", "--bootstrap"]);
    const detail = JSON.stringify({ code: result.code, stdout: result.stdout.slice(0, 4000), stderr: result.stderr, seen });
    expect(result.code, detail).toBe(0);
    const limited = `Limited to ${A}'s own bootstrap`;
    expect(result.stdout.split(limited).length - 1, detail).toBe(1);
    const notMeasured = `not measured: needs admin credentials (signed as ${A})`;
    expect(result.stdout, detail).toContain(notMeasured);
    expect(result.stdout.indexOf(limited), detail).toBeLessThan(result.stdout.indexOf(notMeasured));
    expect(seen.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(seen.filter((r) => r.path === "/BootstrapMemories" && r.agentId !== A), detail).toEqual([]);
  }, 60_000);

  test("no pinned agent, an unloadable key and an unknown agent's key sorting first: the bootstrap is signed with the key that signed /HealthDetail", async () => {
    // "a-broken" does not load; "a-stale" loads but names an agent Harper does not know.
    writeFileSync(join(home, ".flair", "keys", "a-broken.key"), "not an ed25519 key", { mode: 0o600 });
    writeFileSync(join(home, ".flair", "keys", "a-stale.key"), randomBytes(32), { mode: 0o600 });
    seen.length = 0;
    const result = await runCli(["status", "deep", "--bootstrap", "--json"], { FLAIR_AGENT_ID: undefined });
    const detail = JSON.stringify({ code: result.code, stdout: result.stdout.slice(0, 4000), stderr: result.stderr, seen });
    expect(result.code, detail).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(Object.keys(out.bootstrapBytes ?? {}), detail).toEqual([A]);
    expect(out.bootstrapBytes[A].error, detail).toBeUndefined();
    expect(out.bootstrapBytes[A].bytes, detail).toBeGreaterThan(0);
    expect(out.bootstrapNotMeasured, detail).toEqual({ [B]: `not measured: needs admin credentials (signed as ${A})` });
    expect(seen.filter((r) => r.scheme === "Basic"), detail).toEqual([]);
    expect(seen.filter((r) => r.path === "/BootstrapMemories"), detail).toEqual([{ method: "POST", path: "/BootstrapMemories", scheme: "TPS-Ed25519", agentId: A }]);
  }, 60_000);
});
