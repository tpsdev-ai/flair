/**
 * local-delete-instance-2225.test.ts — the CLI's local delete paths against a
 * REAL ephemeral Harper (flair#2225, under #2213).
 *
 * `memory hygiene --apply` and `agent remove` pair the operations port they
 * scanned with the HTTP port Harper's own `get_configuration` reports, once the
 * OS listener table shows one process with a recognized Harper command line
 * listening on both, unchanged across two reads (src/lib/local-delete-instance.ts,
 * flair#2526). Then they delete: Memory purges through the CLI's real api()
 * transport to the HTTP port, Soul rows through the ops API's `delete`, and the
 * Agent row through POST /AgentAdminMutation. These tests run the real commands against a scratch Harper and
 * assert that deletes land on the scanned instance, that each deleted Memory
 * row is recorded in the MemoryDeletionHistory table the integrity watcher
 * reads, and that an unreadable or unpaired configuration is refused before
 * any delete or any request to the HTTP port.
 *
 * Throwaway HOME + data dir, OS-assigned ports (never 9925/9926, never ~/.flair).
 */
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { nodeBin } from "../helpers/node-runtime.js";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLI = join(REPO_ROOT, "dist", "cli.js");
setDefaultTimeout(180_000);

let harper: HarperInstance;
const homes: string[] = [];

const adminAuth = () =>
  "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");
const opsPort = () => Number(new URL(harper.opsURL).port);
const httpPort = () => Number(new URL(harper.httpURL).port);

async function ops(body: unknown): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`ops ${(body as any)?.operation ?? "call"} failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

async function insertMemory(rec: { id: string; agentId: string; content: string; durability: string }): Promise<void> {
  await ops({
    operation: "insert",
    database: "flair",
    table: "Memory",
    records: [{ ...rec, instanceToken: randomUUID(), createdAt: new Date().toISOString() }],
  });
}

async function insertAgent(id: string): Promise<void> {
  await ops({
    operation: "insert",
    database: "flair",
    table: "Agent",
    records: [{ id, name: "Agent B", publicKey: "test-agent-b-public-key", createdAt: new Date().toISOString() }],
  });
}

async function memoryExists(id: string): Promise<boolean> {
  const rows = await ops({
    operation: "search_by_value",
    database: "flair",
    table: "Memory",
    search_attribute: "id",
    search_value: id,
    get_attributes: ["id"],
  });
  return Array.isArray(rows) && rows.some((r: any) => r?.id === id);
}

/** Rows in MemoryDeletionHistory for one memory id — the table the watcher reads. */
async function historyFor(memoryId: string): Promise<any[]> {
  const rows = await ops({
    operation: "search_by_value",
    database: "flair",
    table: "MemoryDeletionHistory",
    search_attribute: "id",
    search_value: "*",
    get_attributes: ["id", "memoryId", "memoryInstanceToken", "durability"],
  });
  return Array.isArray(rows) ? rows.filter((r: any) => r?.memoryId === memoryId) : [];
}

interface SigningAgent { id: string; publicKey: string; secretKey: Uint8Array }
function signingAgent(id: string): SigningAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}
const PLAIN_AGENT = signingAgent("agent-purge-plain");
const ADMIN_AGENT = signingAgent("agent-purge-admin");

function ed25519(who: SigningAgent, method: string, path: string): string {
  const ts = String(Date.now());
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${who.id}:${ts}:${nonce}:${method}:${path}`), who.secretKey);
  return `TPS-Ed25519 ${who.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** POST a JSON body as a signing agent or with the instance's Basic admin credentials. */
async function postAs(who: SigningAgent | "basic", path: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: who === "basic" ? adminAuth() : ed25519(who, "POST", path) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

/** A fresh scratch HOME under the OS temp dir (never ~/.flair). */
function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "flair-2225-home-"));
  homes.push(home);
  return home;
}

interface CliRun {
  code: number | null;
  out: string;
}

async function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<CliRun> {
  return await runProcess([CLI, ...args], home, extraEnv);
}

/** Run Node, or `sh` with `bin` first on the PATH, with this instance's administrator and no other target or identity. */
async function runProcess(args: string[], home: string, extraEnv: Record<string, string>, shell?: { cwd: string; bin: string }): Promise<CliRun> {
  const env: Record<string, string | undefined> = { ...process.env };
  // Strip ambient target/identity so the CLI targets this scratch instance.
  delete env.FLAIR_URL;
  delete env.FLAIR_TARGET;
  delete env.FLAIR_OPS_TARGET;
  delete env.FLAIR_OPS_PORT;
  delete env.FLAIR_AGENT_ID;
  delete env.FLAIR_TOKEN;
  env.HOME = home;
  env.FLAIR_ADMIN_USER = harper.admin.username;
  env.FLAIR_ADMIN_PASS = harper.admin.password;
  Object.assign(env, extraEnv);
  return await new Promise<CliRun>((resolve, reject) => {
    const node = nodeBin({ env: env as Record<string, string> });
    if (shell) Object.assign(env, { PATH: `${shell.bin}:${env.PATH}`, TEST_NODE: node, TEST_CLI: CLI });
    const child = spawn(shell ? "/bin/sh" : node, args, {
      cwd: shell?.cwd,
      env: env as Record<string, string>,
      timeout: 90_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

/**
 * Run the `flair agent show` line that a stopped removal prints, as a shell
 * reads it, where the environment names another operations port and another
 * agent. The folder holds a file for each of `files`, which an unquoted `*`
 * would match. Returns the Agent row it shows.
 */
async function runPrintedShow(stopped: string, home: string, files: string[] = []): Promise<any> {
  const line = /Look at the row before you run this command again: `([^`]+)`/.exec(stopped)?.[1];
  expect(line, stopped).toBeDefined();
  const shell = { cwd: join(home, "work"), bin: join(home, "bin") };
  mkdirSync(shell.cwd, { recursive: true });
  mkdirSync(shell.bin, { recursive: true });
  for (const name of files) writeFileSync(join(shell.cwd, name), "");
  writeFileSync(join(shell.bin, "flair"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_CLI" "$@"\n', { mode: 0o755 });
  const script = join(home, "printed.sh");
  writeFileSync(script, `${line}\n`);
  const shown = await runProcess([script], home, { FLAIR_OPS_PORT: "1", FLAIR_AGENT_ID: "agent-other" }, shell);
  expect(shown.code, shown.out).toBe(0);
  return JSON.parse(shown.out);
}

function runIntegrityCheck(home: string, port: number): { code: number | null; out: string; json: any } {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.FLAIR_URL;
  delete env.FLAIR_TARGET;
  delete env.FLAIR_OPS_PORT;
  env.HOME = home;
  env.FLAIR_ADMIN_USER = harper.admin.username;
  env.FLAIR_ADMIN_PASS = harper.admin.password;
  const r = spawnSync(nodeBin({ env }), [CLI, "integrity", "check", "--json", "--ops-port", String(port)], {
    encoding: "utf-8",
    env: env as Record<string, string>,
    timeout: 90_000,
    killSignal: "SIGTERM",
  });
  const stdout = r.stdout ?? "";
  let json: any = null;
  try {
    json = JSON.parse(stdout.trim().split("\n").filter((l) => l.trim().length > 0).pop() ?? "");
  } catch {
    /* leave null */
  }
  return { code: r.status, out: `${stdout}${r.stderr ?? ""}`, json };
}

/** A bound port with nothing listening on it (the listener is closed first). */
async function freeThenClosedPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

/** A stub ops endpoint that reports an operations port it does not serve. */
async function startMismatchStub(): Promise<{ port: number; configurations: number; deletes: number; close: () => Promise<void> }> {
  const state = { configurations: 0, deletes: 0 };
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const port = (srv.address() as { port: number }).port;
      let parsed: any = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      if (parsed?.operation === "get_configuration") state.configurations++;
      if (parsed?.operation === "delete") state.deletes++;
      res.writeHead(200, { "Content-Type": "application/json" });
      // The served operations port is this listener's port, but the body claims
      // a different one — the pairing does not hold.
      res.end(JSON.stringify({ http: { port: `127.0.0.1:${httpPort()}` }, operationsApi: { network: { port: port === 65535 ? 65534 : port + 1 } } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as { port: number }).port;
  return {
    port,
    get configurations() {
      return state.configurations;
    },
    get deletes() {
      return state.deletes;
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

/**
 * A stub ops endpoint whose configuration agrees with the probe — its own ops
 * port and Harper's real HTTP port — but which is not Harper: the OS lists this
 * test process on its port and Harper's own process on the HTTP port.
 */
async function startStaleConfigStub(namedHttpPort: () => number = httpPort): Promise<{ port: number; configurations: number; deletes: number; close: () => Promise<void> }> {
  const state = { configurations: 0, deletes: 0 };
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const port = (srv.address() as { port: number }).port;
      let parsed: any = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      if (parsed?.operation === "get_configuration") state.configurations++;
      if (parsed?.operation === "delete") state.deletes++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ http: { port: `127.0.0.1:${namedHttpPort()}` }, operationsApi: { network: { port: port } } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as { port: number }).port;
  return {
    port,
    get configurations() {
      return state.configurations;
    },
    get deletes() {
      return state.deletes;
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

/** A listener answering 200 to everything that records each request's headers. */
async function startHeaderCapture(): Promise<{ port: number; requests: Array<{ url: string; headers: Record<string, unknown> }>; close: () => Promise<void> }> {
  const requests: Array<{ url: string; headers: Record<string, unknown> }> = [];
  const srv = createServer((req, res) => {
    requests.push({ url: req.url ?? "", headers: { ...req.headers } });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (srv.address() as { port: number }).port,
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

beforeAll(async () => {
  ensureCliBuild();
  harper = await startHarper();
  // OS-assigned, and never the reserved production ports.
  expect([9925, 9926]).not.toContain(opsPort());
  expect([9925, 9926]).not.toContain(httpPort());
  // Signing agents for the /MemoryPurge authority tests.
  await ops({
    operation: "insert",
    database: "flair",
    table: "Agent",
    records: [
      { id: PLAIN_AGENT.id, name: PLAIN_AGENT.id, role: "agent", publicKey: PLAIN_AGENT.publicKey, createdAt: new Date().toISOString() },
      { id: ADMIN_AGENT.id, name: ADMIN_AGENT.id, role: "admin", admin: true, publicKey: ADMIN_AGENT.publicKey, createdAt: new Date().toISOString() },
    ],
  });
}, 180_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#2225 — CLI local deletes on a real Harper", () => {
  test("memory hygiene --apply deletes on the scanned instance and records each delete the watcher reads", async () => {
    const home = scratchHome();
    const ids = ["agent-hyg-compact-1", "agent-hyg-compact-2"];
    for (const id of ids) await insertMemory({ id, agentId: "agent-hyg", content: "junk row", durability: "permanent" });

    const base = runIntegrityCheck(home, opsPort());
    expect(base.code, base.out).toBe(0);
    expect(base.json?.status).toBe("baseline");

    const run = await runCli(
      ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(opsPort())],
      home,
    );
    expect(run.code, run.out).toBe(0);

    for (const id of ids) {
      expect(await memoryExists(id)).toBe(false);
      const history = await historyFor(id);
      expect(history.length).toBe(1);
      expect(history[0].durability).toBe("permanent");
    }

    // The watcher reads the same table: the deletes are attributed, not losses.
    const after = runIntegrityCheck(home, opsPort());
    expect(after.code, after.out).toBe(0);
    expect(after.json?.status).toBe("healthy");
    expect(after.json?.losses).toEqual([]);
    expect((after.json?.attributedDeletes ?? []).map((d: any) => d.id).sort()).toEqual([...ids].sort());
  }, 300_000);

  test("agent remove deletes on the scanned instance and records the delete the watcher reads", async () => {
    const home = scratchHome();
    const agentId = "agent-b";
    const memoryId = "agent-b-memory-1";
    await insertAgent(agentId);
    await insertMemory({ id: memoryId, agentId, content: "a durable memory owned by agent b", durability: "permanent" });

    const base = runIntegrityCheck(home, opsPort());
    expect(base.code, base.out).toBe(0);
    expect(base.json?.status).toBe("baseline");

    const run = await runCli(
      ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())],
      home,
    );
    expect(run.code, run.out).toBe(0);
    expect(await memoryExists(memoryId)).toBe(false);

    const history = await historyFor(memoryId);
    expect(history.length).toBe(1);
    expect(history[0].durability).toBe("permanent");

    const after = runIntegrityCheck(home, opsPort());
    expect(after.code, after.out).toBe(0);
    expect(after.json?.status).toBe("healthy");
    expect(after.json?.losses).toEqual([]);
    expect((after.json?.attributedDeletes ?? []).map((d: any) => d.id)).toContain(memoryId);
  }, 300_000);

  test("agent remove --keep-keys leaves a same-name key in the default keys directory byte-identical", async () => {
    const home = scratchHome();
    const agentId = "agent-keep-keys";
    await insertAgent(agentId);
    const keysDir = join(home, ".flair", "keys");
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${agentId}.key`);
    const unrelatedBytes = "unrelated default-directory key bytes\n";
    writeFileSync(keyPath, unrelatedBytes);

    const run = await runCli(
      ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())],
      home,
    );
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain("Key files preserved (--keep-keys).");
    const agentLeft = await ops({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: agentId, get_attributes: ["id"],
    });
    expect(agentLeft).toEqual([]);
    expect(readFileSync(keyPath, "utf8")).toBe(unrelatedBytes);
  }, 300_000);

  test("agent remove stops for a pointer whose Memory is gone, not for one on another agent's stored Memory", async () => {
    const home = scratchHome();
    const author = signingAgent("agent-pointer-author");
    const storedId = "agent-pointer-stored";
    const goneId = "agent-pointer-gone";
    await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: author.id, name: author.id, role: "admin", admin: true, publicKey: author.publicKey, createdAt: "2026-02-03T04:05:06.789Z" }],
    });
    await insertAgent("agent-pointer-owner");
    // An administrator agent writes another agent's Memory with a pointer: the
    // server stamps the pointer with the writer.
    const hostSource = { v: 1, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };
    for (const id of [storedId, goneId]) {
      const written = await postAs(author, "/Memory", { id, agentId: "agent-pointer-owner", content: `a note about ${id}`, durability: "standard", hostSource });
      expect(written.status, written.text).toBeLessThan(300);
    }
    // One Memory goes without its pointer, as after a failed pointer cleanup.
    await ops({ operation: "delete", database: "flair", table: "Memory", ids: [goneId] });
    const pointers = async () => (await ops({
      operation: "search_by_conditions", database: "flair", table: "MemoryHostSource", operator: "and",
      conditions: [{ search_attribute: "authorId", search_type: "equals", search_value: author.id }],
      get_attributes: ["memoryId", "authorId"],
    })).map((row: any) => row.memoryId).sort();
    expect(await pointers()).toEqual([goneId, storedId].sort());
    const agentRows = () => ops({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: author.id, get_attributes: ["id"],
    });

    const remove = ["agent", "remove", author.id, "--force", "--keep-keys", "--ops-port", String(opsPort())];
    const stopped = await runCli(remove, home);
    expect(stopped.code, stopped.out).toBe(1);
    expect(stopped.out).toContain(`1 memory pointer row(s) for '${author.id}' point to a Memory that is no longer stored: ${goneId}.`);
    // Run as printed, where the environment names another operations port and another agent.
    const printed = /`FLAIR_URL=(\S+) FLAIR_OPS_TARGET=(\S+) flair (rem light --agent agent-pointer-author)`/.exec(stopped.out);
    expect(printed, stopped.out).not.toBeNull();
    expect(await agentRows()).toEqual([{ id: author.id }]);

    expect(stopped.out).toContain(`set FLAIR_ADMIN_USER to '${harper.admin.username}' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN`);
    expect(stopped.out).toContain("This run read the agent created at 2026-02-03T04:05:06.789Z.");
    expect(await runPrintedShow(stopped.out, home)).toMatchObject({ id: author.id, createdAt: "2026-02-03T04:05:06.789Z" });
    const maintenance = await runCli(printed![3].split(" "), home, {
      FLAIR_URL: printed![1], FLAIR_OPS_TARGET: printed![2], FLAIR_OPS_PORT: "1", FLAIR_AGENT_ID: "agent-other",
    });
    expect(maintenance.code, maintenance.out).toBe(0);
    expect(await pointers(), "the printed run clears only the leftover pointer").toEqual([storedId]);

    const removed = await runCli(remove, home);
    expect(removed.code, removed.out).toBe(0);
    expect(await agentRows()).toEqual([]);
    expect(await memoryExists(storedId), "the other agent's Memory is still stored").toBe(true);
  }, 300_000);

  test("agent remove prints the creation time and the show command of exactly the id, where the id holds a wildcard", async () => {
    const home = scratchHome();
    // The operations API answers all three rows for this id, and the first one
    // is another agent's. The leading dash is an option to a parser without `--`.
    const id = "-agent-time*";
    const others = ["-agent-time", "-agent-time2"];
    const created: Record<string, string> = {
      [others[0]]: "2026-01-01T01:01:01.111Z", [id]: "2026-02-02T02:02:02.222Z", [others[1]]: "2026-03-03T03:03:03.333Z",
    };
    await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: Object.entries(created).map(([agentId, createdAt]) => ({ id: agentId, name: agentId, publicKey: `key of ${agentId}`, createdAt })),
    });
    const matched = await ops({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: id, get_attributes: ["id"],
    });
    expect(matched.map((row: any) => row.id)).toEqual([others[0], id, others[1]]);
    // A pointer row without its Memory stops the removal before the Agent row.
    await ops({
      operation: "insert", database: "flair", table: "MemoryHostSource",
      records: [{ memoryId: "agent-time-gone", authorId: id, hostSource: JSON.stringify({ v: 1, host: "openclaw", kind: "run", id: "run-1" }), receivedAt: created[id] }],
    });

    const stopped = await runCli(["agent", "remove", "--force", "--keep-keys", "--ops-port", String(opsPort()), "--", id], home);
    expect(stopped.code, stopped.out).toBe(1);
    expect(stopped.out).toContain("point to a Memory that is no longer stored: agent-time-gone.");
    expect(stopped.out).toContain(`This run read the agent created at ${created[id]}.`);
    expect(await runPrintedShow(stopped.out, home, others)).toMatchObject({ id, createdAt: created[id] });
  }, 300_000);

  test.each(["memory hygiene", "agent remove"])("%s refuses a conflicting explicit HTTP port", async (command) => {
    const home = scratchHome();
    const agentId = `agent-conflict-${command === "memory hygiene" ? "hyg" : "remove"}`;
    const id = `${agentId}-compact-1`;
    await insertAgent(agentId);
    await insertMemory({ id, agentId, content: "junk row", durability: "permanent" });
    const before = await historyFor(id);
    const conflictingPort = await freeThenClosedPort();
    expect(conflictingPort).not.toBe(httpPort());
    const args = command === "memory hygiene"
      ? ["memory", "hygiene", "--apply", "--pattern", "compact-id"]
      : ["agent", "remove", agentId, "--force", "--keep-keys"];
    const run = await runCli(
      [...args, "--ops-port", String(opsPort()), "--port", String(conflictingPort)],
      home,
    );
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain(
      `--port ${conflictingPort} does not match --ops-port ${opsPort()}'s HTTP endpoint ${httpPort()}; refusing deletion`,
    );
    expect(await memoryExists(id)).toBe(true);
    expect(await historyFor(id)).toEqual(before);
  }, 300_000);

  test("an unreadable or unpaired configuration refuses before any delete", async () => {
    const home = scratchHome();
    const id = "agent-hyg-compact-3";
    await insertMemory({ id, agentId: "agent-hyg", content: "junk row", durability: "permanent" });

    // (i) nothing serving the ops port. Since flair#3232 (R3-1) the listener
    // table is read before any request, so the refusal comes from it and names
    // the port the command chose.
    const closed = await freeThenClosedPort();
    const closedRun = await runCli(
      ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(closed)],
      home,
    );
    expect(closedRun.code, closedRun.out).not.toBe(0);
    expect(closedRun.out).toContain("refusing deletion");
    expect(closedRun.out).toContain(`no process this CLI can see listening on ops port ${closed}`);
    expect(closedRun.out).toContain(`Point this command at the ops port of the instance it should reach, or start the instance that serves ops port ${closed}`);
    expect(await memoryExists(id)).toBe(true);

    // (ii) the instance's own HTTP port is not a paired operations endpoint.
    const httpRun = await runCli(
      ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(httpPort())],
      home,
    );
    expect(httpRun.code, httpRun.out).not.toBe(0);
    expect(httpRun.out).toContain("refusing deletion");
    // A refusal with no remedy from the pair check carries the delete path's own.
    expect(httpRun.out).toContain("Pass --ops-port with the ops port of the instance to delete from");
    expect(await memoryExists(id)).toBe(true);

    // (iii) a stub reporting an operations port it does not serve.
    const stub = await startMismatchStub();
    try {
      const stubRun = await runCli(
        ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(stub.port)],
        home,
      );
      expect(stubRun.code, stubRun.out).not.toBe(0);
      expect(stubRun.out).toContain(`--ops-port ${stub.port}: the local HTTP/ops pair could not be proven`);
      // flair#3232 (R3-1): the stub is not a Harper process, so it receives no
      // request: the credential is sent only after the ops listener is proven.
      expect(stub.configurations).toBe(0);
      expect(stub.deletes).toBe(0);
      expect(await memoryExists(id)).toBe(true);
    } finally {
      await stub.close();
    }

    // (iv) a configuration whose ports match, served by a process that is not
    // Harper and not the one listening on the HTTP port it names (flair#2526).
    const stale = await startStaleConfigStub();
    try {
      const staleRun = await runCli(
        ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(stale.port)],
        home,
      );
      expect(staleRun.code, staleRun.out).not.toBe(0);
      expect(staleRun.out).toContain("refusing deletion");
      expect(staleRun.out).toContain(`listening on ops port ${stale.port}, does not have a recognized Harper command line`);
      expect(stale.configurations).toBe(0); // flair#3232 (R3-1), as in (iii)
      expect(stale.deletes).toBe(0);
      expect(await memoryExists(id)).toBe(true);
    } finally {
      await stale.close();
    }

    // (v) the configuration names a 200-answering listener that is not the
    // instance: both delete commands refuse before sending it anything, so no
    // credential reaches it (flair#2526).
    const capture = await startHeaderCapture();
    const decoy = await startStaleConfigStub(() => capture.port);
    try {
      for (const args of [
        ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(decoy.port)],
        ["agent", "remove", "agent-hyg", "--force", "--keep-keys", "--ops-port", String(decoy.port)],
      ]) {
        const run = await runCli(args, home);
        expect(run.code, run.out).not.toBe(0);
        expect(run.out).toContain("refusing deletion");
      }
      expect(capture.requests, "a delete command sent a request to the unproven HTTP port").toEqual([]);
      expect(decoy.deletes).toBe(0);
      expect(await memoryExists(id)).toBe(true);
    } finally {
      await decoy.close();
      await capture.close();
    }
  }, 300_000);
});

// ─── post-merge audit (#2225 finding 1) ──────────────────────────────────────
// A destructive CLI delete that reports a row as removed must leave no Memory
// row stored. A skill-tagged row is the case the REST delete route versions
// instead of removing, so it is pinned here explicitly.
describe("audit #2225 — CLI deletes leave no skill-tagged Memory row stored", () => {
 async function putSkill(id: string, agentId: string, content: string): Promise<void> {
 // Right after boot the InstructionVersion per-key lock can answer 503
 // (instruction_version_lock_unavailable); retry that one status, bounded.
 let status = 0;
 let text = "";
 for (let attempt = 0; attempt < 60; attempt++) {
 const res = await fetch(`${harper.httpURL}/Memory/${encodeURIComponent(id)}`, {
 method: "PUT",
 headers: { "Content-Type": "application/json", Authorization: adminAuth() },
 body: JSON.stringify({ id, agentId, content, trigger: `when to ${content}`, tags: ["skill"], durability: "persistent" }),
 signal: AbortSignal.timeout(30_000),
 });
 status = res.status;
 text = await res.text();
 if (status !== 503 || !text.includes("instruction_version_lock_unavailable")) break;
 await new Promise((r) => setTimeout(r, 500));
 }
 expect(status, text.slice(0, 300)).toBeLessThan(300);
 }

 async function storedRows(id: string): Promise<any[]> {
 const rows = await ops({
 operation: "search_by_value",
 database: "flair",
 table: "Memory",
 search_attribute: "id",
 search_value: id,
 get_attributes: ["id", "agentId", "tags", "validTo"],
 });
 return Array.isArray(rows) ? rows.filter((r: any) => r?.id === id) : [];
 }

 test("agent remove physically removes the removed agent's skill-tagged Memory row", async () => {
 const home = scratchHome();
 const agentId = "agent-skill-owner";
 const skillId = "agent-skill-owner-skill-1";
 await insertAgent(agentId);
 await putSkill(skillId, agentId, "a skill owned by the agent being removed");
 expect(await storedRows(skillId)).toHaveLength(1);

 const run = await runCli(
 ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())],
 home,
 );
 expect(run.code, run.out).toBe(0);
 expect(run.out).toContain(`Agent '${agentId}' removed successfully`);
 const left = await storedRows(skillId);
 expect(left, `still stored after a reported removal: ${JSON.stringify(left)}`).toEqual([]);
 }, 300_000);

 test("agent remove completes and removes every version row of an updated skill", async () => {
 const home = scratchHome();
 const agentId = "agent-skill-updated";
 const skillId = "agent-skill-updated-skill-1";
 await insertAgent(agentId);
 await putSkill(skillId, agentId, "first version of the skill");
 await putSkill(skillId, agentId, "second version of the skill");
 const before = await ops({
 operation: "search_by_value", database: "flair", table: "Memory",
 search_attribute: "agentId", search_value: agentId, get_attributes: ["id", "validTo"],
 });
 expect(before.length).toBe(2);

 const run = await runCli(
 ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())],
 home,
 );
 const agentLeft = await ops({
 operation: "search_by_value", database: "flair", table: "Agent",
 search_attribute: "id", search_value: agentId, get_attributes: ["id"],
 });
 expect(run.code, `${run.out}\nAgent rows left: ${JSON.stringify(agentLeft)}`).toBe(0);
 expect(agentLeft).toEqual([]);
 const left = await ops({
 operation: "search_by_value", database: "flair", table: "Memory",
 search_attribute: "agentId", search_value: agentId, get_attributes: ["id", "validTo"],
 });
 expect(left, `still stored after agent remove: ${JSON.stringify(left)}`).toEqual([]);
 }, 300_000);

 test("memory hygiene --apply physically removes a matched skill-tagged row it reports as deleted", async () => {
 const home = scratchHome();
 const skillId = "agent-hygskill-compact-1";
 await insertAgent("agent-hygskill");
 await putSkill(skillId, "agent-hygskill", "a skill row matched by the compact-id pattern");
 expect(await storedRows(skillId)).toHaveLength(1);

 const run = await runCli(
 ["memory", "hygiene", "--apply", "--pattern", "compact-id", "--ops-port", String(opsPort())],
 home,
 );
 expect(run.code, run.out).toBe(0);
 expect(run.out).toContain("Deleted");
 const left = await storedRows(skillId);
 expect(left, `still stored after hygiene reported it deleted: ${JSON.stringify(left)}`).toEqual([]);
 }, 300_000);

 test.each(["first", "latest"])("POST /MemoryPurge given only the %s version id of an updated skill removes every version row", async (which) => {
 const agentId = `agent-lineage-${which}`;
 const skillId = `${agentId}-skill-1`;
 await insertAgent(agentId);
 await putSkill(skillId, agentId, "first version of the skill");
 await putSkill(skillId, agentId, "second version of the skill");
 const versions = await ops({
 operation: "search_by_value", database: "flair", table: "Memory",
 search_attribute: "agentId", search_value: agentId, get_attributes: ["id"],
 });
 const versionIds: string[] = versions.map((r: any) => r.id).sort();
 expect(versionIds.length).toBe(2);
 expect(versionIds).toContain(skillId);
 const submitted = which === "first" ? skillId : versionIds.find((id) => id !== skillId)!;

 const res = await postAs("basic", "/MemoryPurge", { ids: [submitted] });
 expect(res.status, res.text.slice(0, 300)).toBe(200);
 expect(JSON.parse(res.text).removedIds.slice().sort()).toEqual(versionIds);
 const left = await ops({
 operation: "search_by_value", database: "flair", table: "Memory",
 search_attribute: "agentId", search_value: agentId, get_attributes: ["id"],
 });
 expect(left, `still stored after purging ${submitted}: ${JSON.stringify(left)}`).toEqual([]);
 }, 300_000);
});

// ─── POST /MemoryPurge authority and named-target refusals ──────────────────
describe("POST /MemoryPurge on a real Harper", () => {
  test("an agent signature and an admin agent signature are refused with nothing deleted; Basic operator credentials remove the row", async () => {
    // Positive control: the admin agent is an admin on this instance (an
    // admin-only endpoint accepts it and refuses the plain agent).
    const adminControl = await postAs(ADMIN_AGENT, "/MemoryDedupStats", {});
    expect(adminControl.status, adminControl.text.slice(0, 300)).toBe(200);
    const plainControl = await postAs(PLAIN_AGENT, "/MemoryDedupStats", {});
    expect(plainControl.status, plainControl.text.slice(0, 300)).toBe(403);

    const id = "agent-purge-auth-1";
    await insertMemory({ id, agentId: PLAIN_AGENT.id, content: "a durable row", durability: "permanent" });
    for (const who of [PLAIN_AGENT, ADMIN_AGENT]) {
      const res = await postAs(who, "/MemoryPurge", { ids: [id] });
      expect(res.status, `${who.id}: ${res.text.slice(0, 300)}`).toBe(403);
      expect(await memoryExists(id)).toBe(true);
      expect(await historyFor(id)).toEqual([]);
    }

    const res = await postAs("basic", "/MemoryPurge", { ids: [id] });
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ removed: 1, removedIds: [id] });
    expect(await memoryExists(id)).toBe(false);
    expect((await historyFor(id)).length).toBe(1);
  }, 300_000);

  test("a named id that is not stored fails the call by name and removes nothing", async () => {
    const present = "agent-purge-missing-1";
    const absent = "agent-purge-missing-absent";
    await insertMemory({ id: present, agentId: PLAIN_AGENT.id, content: "a durable row", durability: "permanent" });
    const res = await postAs("basic", "/MemoryPurge", { ids: [present, absent] });
    expect(res.status, res.text.slice(0, 300)).toBe(404);
    expect(JSON.parse(res.text)).toEqual({ error: "memory_purge_target_missing", ids: [absent] });
    expect(await memoryExists(present)).toBe(true);
    expect(await historyFor(present)).toEqual([]);
  }, 300_000);

  test("an id list with a non-string entry is refused and removes nothing", async () => {
    const present = "agent-purge-shape-1";
    await insertMemory({ id: present, agentId: PLAIN_AGENT.id, content: "a durable row", durability: "permanent" });
    const res = await postAs("basic", "/MemoryPurge", { ids: [present, 7] });
    expect(res.status, res.text.slice(0, 300)).toBe(400);
    expect(JSON.parse(res.text).error).toBe("memory_purge_ids_invalid");
    expect(await memoryExists(present)).toBe(true);
    expect(await historyFor(present)).toEqual([]);
  }, 300_000);
});

// ─── flair#2351 — agent remove confirms the Soul cleanup ──────────────────────
describe("flair#2351 — agent remove confirms the agent's Soul rows are gone", () => {
  async function insertSoul(rec: { id: string; agentId: string; key: string; value: string }): Promise<void> {
    const res = await fetch(harper.opsURL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({
        operation: "insert",
        database: "flair",
        table: "Soul",
        records: [{ ...rec, createdAt: new Date().toISOString() }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    expect(res.status, `Soul insert ${rec.id} → ${res.status}: ${(await res.text()).slice(0, 200)}`).toBe(200);
  }

  async function soulsFor(agentId: string): Promise<any[]> {
    const rows = await ops({
      operation: "search_by_conditions",
      database: "flair",
      table: "Soul",
      operator: "and",
      conditions: [{ search_attribute: "agentId", search_type: "equals", search_value: agentId }],
      get_attributes: ["id", "agentId", "key"],
    });
    return Array.isArray(rows) ? rows.filter((r: any) => r?.agentId === agentId) : rows;
  }

  test("agent remove preserves other owners’ Memory and Soul rows and confirms the selected owner’s removal", async () => {
    const home = scratchHome();
    const agentId = "agent-soul-owner*";
    const otherId = "agent-soul-owner2";
    for (const owner of [agentId, otherId]) {
      await insertAgent(owner);
      for (const key of ["mission", "tone"]) {
        await insertSoul({ id: `${owner}:${key}`, agentId: owner, key, value: "plain" });
        await insertMemory({ id: `${owner}-memory-${key}`, agentId: owner, content: "plain", durability: "permanent" });
      }
    }
    const rowsFor = (table: "Memory" | "Soul" | "Agent", owner: string) => ops({
      operation: "search_by_conditions", database: "flair", table, operator: "and",
      conditions: [{ search_attribute: table === "Agent" ? "id" : "agentId", search_type: "equals", search_value: owner }],
      get_attributes: ["*"],
    });
    const otherMemories = await rowsFor("Memory", otherId);
    const otherSouls = await rowsFor("Soul", otherId);
    expect(otherMemories).toHaveLength(2);
    expect(otherSouls).toHaveLength(2);
    expect((await soulsFor(agentId)).length).toBe(2);

    const run = await runCli(
      ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())],
      home,
    );
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain(`Agent '${agentId}' removed successfully`);

    const souls = await soulsFor(agentId);
    expect(souls, `Soul rows left after agent remove: ${JSON.stringify(souls)}`).toEqual([]);
    expect(await rowsFor("Memory", agentId)).toEqual([]);
    expect(await rowsFor("Memory", otherId)).toEqual(otherMemories);
    expect(await rowsFor("Soul", otherId)).toEqual(otherSouls);
    expect(await rowsFor("Agent", otherId)).toHaveLength(1);
    const agent = await rowsFor("Agent", agentId);
    expect(agent, `Agent row left after agent remove: ${JSON.stringify(agent)}`).toEqual([]);
  }, 300_000);

  test("agent remove names the paired instances, not a revoked one, and the command it prints disables the agent", async () => {
    const home = scratchHome();
    const agentId = "agent-on-paired";
    const peer = (id: string, status: string) => ops({
      operation: "insert", database: "flair", table: "Peer",
      records: [{ id, role: "spoke", status, publicKey: `key of ${id}`, createdAt: new Date().toISOString() }],
    });
    const remove = async () => {
      await insertAgent(agentId);
      const run = await runCli(["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())], home);
      expect(run.code, run.out).toBe(0);
      expect(run.out).toContain(`Agent '${agentId}' removed successfully`);
      return run.out;
    };
    try {
      expect(await remove(), "no paired instance").toStartWith("Removing agent 'Agent B' (agent-on-paired)");
      await peer("flair_revoked", "revoked");
      expect(await remove(), "a revoked one only").toStartWith("Removing agent 'Agent B' (agent-on-paired)");
      await peer("flair_paired", "paired");
      const out = await remove();
      expect(out).toStartWith("Note: this instance is paired with flair_paired. The removal applies to this instance only.\n");
      expect(out.indexOf("Removing agent 'Agent B'")).toBeGreaterThan(out.indexOf("remove it on every paired instance too"));
      expect(out).not.toContain("flair_revoked");

      // The row is back, as after a sync. Run the command as printed, with the
      // password file filled in, where the environment names another address and administrator.
      const printed = /use `flair (principal disable [^`]+)` instead/.exec(out);
      expect(printed?.[1]).toBe(`principal disable --ops-port ${opsPort()} --admin-user ${harper.admin.username} --admin-pass-file '<path>' -- ${agentId}`);
      await insertAgent(agentId);
      const passFile = join(home, "admin-pass-for-disable");
      writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });
      const disabled = await runCli(printed![1].replace("'<path>'", passFile).split(" "), home,
        { FLAIR_URL: "http://127.0.0.1:1", FLAIR_ADMIN_USER: "someone-else", FLAIR_ADMIN_PASS: "another-password" });
      expect(disabled.code, disabled.out).toBe(0);
      expect(await ops({
        operation: "search_by_value", database: "flair", table: "Agent",
        search_attribute: "id", search_value: agentId, get_attributes: ["id", "status"],
      })).toEqual([{ id: agentId, status: "deactivated" }]);
    } finally {
      await ops({ operation: "delete", database: "flair", table: "Peer", ids: ["flair_revoked", "flair_paired"] });
    }
  }, 300_000);

  test("agent remove cleans up the rows left for an id whose Agent row is gone", async () => {
    const home = scratchHome();
    const agentId = "agent-gone-rows";
    const otherId = "agent-gone-rows-other";
    await insertAgent(otherId);
    await insertSoul({ id: `${agentId}:tone`, agentId, key: "tone", value: "plain" });
    await insertSoul({ id: `${agentId}:mission`, agentId, key: "mission", value: "plain" });
    await insertSoul({ id: `${otherId}:tone`, agentId: otherId, key: "tone", value: "plain" });
    await insertMemory({ id: `${agentId}-memory-1`, agentId, content: "left behind", durability: "permanent" });
    await insertMemory({ id: `${otherId}-memory-1`, agentId: otherId, content: "kept", durability: "permanent" });
    const agentRow = await ops({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: agentId, get_attributes: ["id"],
    });
    expect(agentRow, "the id has no Agent row to begin with").toEqual([]);

    const remove = ["agent", "remove", agentId, "--force", "--keep-keys", "--ops-port", String(opsPort())];
    const run = await runCli(remove, home);
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain(`The rows left for '${agentId}' were deleted; it had no Agent row.`);
    expect(await soulsFor(agentId), `Soul rows left after agent remove: ${JSON.stringify(await soulsFor(agentId))}`).toEqual([]);
    expect(await memoryExists(`${agentId}-memory-1`)).toBe(false);
    expect(await memoryExists(`${otherId}-memory-1`), "the other agent's Memory stays").toBe(true);
    expect(await soulsFor(otherId), "the other agent's Soul row stays").toHaveLength(1);
    expect(await ops({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: otherId, get_attributes: ["id"],
    })).toEqual([{ id: otherId }]);

    const again = await runCli(remove, home);
    expect(again.code, again.out).toBe(1);
    expect(again.out).toContain(`no agent '${agentId}' exists; nothing was deleted`);
  }, 300_000);
});
