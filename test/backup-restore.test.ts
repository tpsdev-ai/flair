/**
 * backup-restore.test.ts — Unit tests for flair backup and restore commands
 *
 * Tests the core backup/restore logic using mock HTTP servers.
 * No real Harper instance required.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";
import { spawnSync, spawn } from "node:child_process";
import { readAdminPassFileSecure } from "../src/cli.js";
import { harperShapedFronts } from "./helpers/harper-shaped-instance.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `flair-backup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

function startMockServer(handler: Handler): Promise<{ server: Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, port });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

function jsonRes(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

/** Answer a backup operations-API row-count request (flair#2228). */
function opsRes(body: string, res: ServerResponse) {
  const b = JSON.parse(body);
  if (b.operation === "describe_table") {
    if (b.exact_count !== true) return jsonRes(res, 400, { error: "exact_count must be true" });
    return jsonRes(res, 200, { record_count: b.table === "Agent" ? AGENTS.length : 0 });
  }
  if (b.operation === "search_by_value") return jsonRes(res, 200, b.table === "Agent" ? AGENTS : []);
  jsonRes(res, 404, { error: "not found" });
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const AGENTS = [
  { id: "flint", name: "Flint" },
  { id: "kern", name: "Kern" },
];

const MEMORIES = [
  { id: "m1", agentId: "flint", content: "Strategy note", type: "lesson" },
  { id: "m2", agentId: "flint", content: "Architecture decision", type: "decision" },
  { id: "m3", agentId: "kern", content: "Review comment", type: "lesson" },
];

const SOULS = [
  { id: "flint:soul", agentId: "flint", key: "soul", value: "I am Flint" },
  { id: "kern:identity", agentId: "kern", key: "identity", value: "Kern the reviewer" },
];

// ─── Inline backup logic (mirrors CLI logic for unit testing) ─────────────────

interface BackupOptions {
  baseUrl: string;
  adminUser: string;
  adminPass: string;
  agentFilter?: string[] | null;
}

interface BackupResult {
  version: number;
  createdAt: string;
  source: string;
  agents: any[];
  memories: any[];
  souls: any[];
}

async function runBackup(opts: BackupOptions): Promise<BackupResult> {
  const auth = `Basic ${Buffer.from(`${opts.adminUser}:${opts.adminPass}`).toString("base64")}`;

  async function adminGet(path: string): Promise<any> {
    const res = await fetch(`${opts.baseUrl}${path}`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`GET ${path} failed (${res.status})`);
    return res.json();
  }

  const allAgents: any[] = await adminGet("/Agent");
  const agents = opts.agentFilter
    ? allAgents.filter((a: any) => opts.agentFilter!.includes(a.id))
    : allAgents;

  const memories: any[] = [];
  for (const agent of agents) {
    try {
      const agentMemories = await adminGet(`/Memory?agentId=${encodeURIComponent(agent.id)}`);
      if (Array.isArray(agentMemories)) memories.push(...agentMemories);
    } catch { /* best effort */ }
  }

  const souls: any[] = [];
  for (const agent of agents) {
    try {
      const agentSouls = await adminGet(`/Soul?agentId=${encodeURIComponent(agent.id)}`);
      if (Array.isArray(agentSouls)) souls.push(...agentSouls);
    } catch { /* best effort */ }
  }

  return { version: 1, createdAt: new Date().toISOString(), source: opts.baseUrl, agents, memories, souls };
}

interface RestoreOptions {
  baseUrl: string;
  adminUser: string;
  adminPass: string;
  mode: "merge" | "replace";
  dryRun?: boolean;
  backup: BackupResult;
}

interface RestoreResult {
  agentCount: number;
  memoryCount: number;
  soulCount: number;
}

async function runRestore(opts: RestoreOptions): Promise<RestoreResult> {
  const { agents = [], memories = [], souls = [] } = opts.backup;
  const auth = `Basic ${Buffer.from(`${opts.adminUser}:${opts.adminPass}`).toString("base64")}`;

  if (opts.dryRun) return { agentCount: 0, memoryCount: 0, soulCount: 0 };

  async function adminPut(path: string, body: unknown): Promise<void> {
    const res = await fetch(`${opts.baseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`PUT ${path} failed (${res.status}): ${text}`);
    }
  }

  async function adminDelete(path: string): Promise<void> {
    const res = await fetch(`${opts.baseUrl}${path}`, {
      method: "DELETE",
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`DELETE ${path} failed (${res.status}): ${text}`);
    }
  }

  if (opts.mode === "replace") {
    for (const m of memories) if (m.id) await adminDelete(`/Memory/${m.id}`).catch(() => {});
    for (const s of souls) if (s.id) await adminDelete(`/Soul/${s.id}`).catch(() => {});
  }

  let agentCount = 0, memoryCount = 0, soulCount = 0;
  for (const a of agents) { try { await adminPut(`/Agent/${a.id}`, a); agentCount++; } catch { /* warn */ } }
  for (const m of memories) { try { await adminPut(`/Memory/${m.id}`, m); memoryCount++; } catch { /* warn */ } }
  for (const s of souls) { try { await adminPut(`/Soul/${s.id}`, s); soulCount++; } catch { /* warn */ } }

  return { agentCount, memoryCount, soulCount };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("flair backup", () => {
  let tmpDir: string;
  let server: { server: Server; url: string; port: number };

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    server = await startMockServer((req, _body, res) => {
      if (req.url === "/Agent") return jsonRes(res, 200, AGENTS);
      if (req.url?.startsWith("/Memory?agentId=flint")) return jsonRes(res, 200, MEMORIES.filter(m => m.agentId === "flint"));
      if (req.url?.startsWith("/Memory?agentId=kern")) return jsonRes(res, 200, MEMORIES.filter(m => m.agentId === "kern"));
      if (req.url?.startsWith("/Soul?agentId=flint")) return jsonRes(res, 200, SOULS.filter(s => s.agentId === "flint"));
      if (req.url?.startsWith("/Soul?agentId=kern")) return jsonRes(res, 200, SOULS.filter(s => s.agentId === "kern"));
      jsonRes(res, 404, { error: "not found" });
    });
  });

  afterEach(async () => {
    await stopServer(server.server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fetches all agents, memories, and souls", async () => {
    const result = await runBackup({ baseUrl: server.url, adminUser: "admin", adminPass: "test123" });
    expect(result.agents).toHaveLength(2);
    expect(result.memories).toHaveLength(3);
    expect(result.souls).toHaveLength(2);
  });

  it("backup has correct version and source", async () => {
    const result = await runBackup({ baseUrl: server.url, adminUser: "admin", adminPass: "test123" });
    expect(result.version).toBe(1);
    expect(result.source).toBe(server.url);
    expect(result.createdAt).toBeTruthy();
  });

  it("filters by agent IDs when specified", async () => {
    const result = await runBackup({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "test123",
      agentFilter: ["flint"],
    });
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].id).toBe("flint");
    expect(result.memories).toHaveLength(2); // only flint's
    expect(result.souls).toHaveLength(1);    // only flint's
  });

  it("uses Basic auth for all requests", async () => {
    const authHeaders: string[] = [];
    await stopServer(server.server);
    server = await startMockServer((req, _body, res) => {
      authHeaders.push(req.headers.authorization ?? "");
      if (req.url === "/Agent") return jsonRes(res, 200, []);
      jsonRes(res, 200, []);
    });

    await runBackup({ baseUrl: server.url, adminUser: "admin", adminPass: "mypass" });

    expect(authHeaders.length).toBeGreaterThan(0);
    const decoded = Buffer.from(authHeaders[0].replace("Basic ", ""), "base64").toString("utf-8");
    expect(decoded).toBe("admin:mypass");
  });

  it("writes valid JSON to output file", async () => {
    const result = await runBackup({ baseUrl: server.url, adminUser: "admin", adminPass: "test123" });
    const outputPath = join(tmpDir, "backup.json");
    writeFileSync(outputPath, JSON.stringify(result, null, 2));

    const parsed = JSON.parse(readFileSync(outputPath, "utf-8"));
    expect(parsed.version).toBe(1);
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.memories).toHaveLength(3);
  });
});

describe("flair restore", () => {
  let tmpDir: string;
  let server: { server: Server; url: string; port: number };
  let requests: Array<{ method: string; path: string; body: string }>;

  const BACKUP: BackupResult = {
    version: 1,
    createdAt: "2026-03-15T00:00:00.000Z",
    source: "http://127.0.0.1:9926",
    agents: AGENTS,
    memories: MEMORIES,
    souls: SOULS,
  };

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    requests = [];
    server = await startMockServer((req, body, res) => {
      requests.push({ method: req.method ?? "GET", path: req.url ?? "/", body });
      if (req.method === "PUT") { res.writeHead(204); res.end(); return; }
      if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
      jsonRes(res, 404, { error: "not found" });
    });
  });

  afterEach(async () => {
    await stopServer(server.server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("restores all records in merge mode", async () => {
    const result = await runRestore({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "test123",
      mode: "merge",
      backup: BACKUP,
    });

    expect(result.agentCount).toBe(2);
    expect(result.memoryCount).toBe(3);
    expect(result.soulCount).toBe(2);

    // Should only have PUT requests (no DELETE in merge mode)
    const deletes = requests.filter(r => r.method === "DELETE");
    expect(deletes).toHaveLength(0);
    const puts = requests.filter(r => r.method === "PUT");
    expect(puts).toHaveLength(7); // 2 agents + 3 memories + 2 souls
  });

  it("deletes existing records before restoring in replace mode", async () => {
    const result = await runRestore({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "test123",
      mode: "replace",
      backup: BACKUP,
    });

    expect(result.agentCount).toBe(2);

    const deletes = requests.filter(r => r.method === "DELETE");
    // Should delete memories + souls before restoring (3 memories + 2 souls = 5 deletes)
    expect(deletes.length).toBe(5);
  });

  it("dry run makes no HTTP requests", async () => {
    const result = await runRestore({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "test123",
      mode: "merge",
      dryRun: true,
      backup: BACKUP,
    });

    expect(result.agentCount).toBe(0);
    expect(result.memoryCount).toBe(0);
    expect(result.soulCount).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("uses Basic auth for restore requests", async () => {
    const authHeaders: string[] = [];
    await stopServer(server.server);
    server = await startMockServer((req, _body, res) => {
      authHeaders.push(req.headers.authorization ?? "");
      res.writeHead(204); res.end();
    });

    await runRestore({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "restorepass",
      mode: "merge",
      backup: { ...BACKUP, agents: [AGENTS[0]], memories: [], souls: [] },
    });

    expect(authHeaders.length).toBeGreaterThan(0);
    const decoded = Buffer.from(authHeaders[0].replace("Basic ", ""), "base64").toString("utf-8");
    expect(decoded).toBe("admin:restorepass");
  });

  it("handles DELETE 404 gracefully in replace mode", async () => {
    await stopServer(server.server);
    server = await startMockServer((req, _body, res) => {
      requests.push({ method: req.method ?? "GET", path: req.url ?? "/", body: "" });
      if (req.method === "DELETE") { res.writeHead(404); res.end(); return; }
      if (req.method === "PUT") { res.writeHead(204); res.end(); return; }
      res.writeHead(404); res.end();
    });

    // Should not throw
    const result = await runRestore({
      baseUrl: server.url,
      adminUser: "admin",
      adminPass: "test123",
      mode: "replace",
      backup: BACKUP,
    });
    expect(result.agentCount).toBe(2);
  });
});

// ─── readAdminPassFileSecure — refuses world/group-readable admin-pass files ──

describe("readAdminPassFileSecure", () => {
  let tmpDir: string;
  let passFile: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    passFile = join(tmpDir, "admin-pass");
  });

  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("returns trimmed contents when mode is 0600", () => {
    writeFileSync(passFile, "topsecret\n", "utf-8");
    chmodSync(passFile, 0o600);
    expect(readAdminPassFileSecure(passFile)).toBe("topsecret");
  });

  it("refuses when group-readable (0640)", () => {
    writeFileSync(passFile, "topsecret\n", "utf-8");
    chmodSync(passFile, 0o640);
    expect(() => readAdminPassFileSecure(passFile)).toThrow(/permissions 640 are too open/);
  });

  it("refuses when world-readable (0644)", () => {
    writeFileSync(passFile, "topsecret\n", "utf-8");
    chmodSync(passFile, 0o644);
    expect(() => readAdminPassFileSecure(passFile)).toThrow(/permissions 644 are too open/);
  });

  it("error message includes chmod 600 remediation", () => {
    writeFileSync(passFile, "topsecret\n", "utf-8");
    chmodSync(passFile, 0o644);
    expect(() => readAdminPassFileSecure(passFile)).toThrow(new RegExp(`chmod 600 ${passFile}`));
  });

  it("refuses when file does not exist", () => {
    expect(() => readAdminPassFileSecure(join(tmpDir, "missing"))).toThrow(/path does not exist/);
  });

  it("refuses when file is whitespace-only", () => {
    writeFileSync(passFile, "   \n\t\n", "utf-8");
    chmodSync(passFile, 0o600);
    expect(() => readAdminPassFileSecure(passFile)).toThrow(/empty or contains only whitespace/);
  });
});

// ─── flair#968: non-TTY stdout routes progress to stderr, archive to file ────
//
// `flair backup > file.json` used to capture the progress report, not the
// archive — exit 0, plausible-looking file, false success. The fix routes
// progress to stderr when stdout is not a TTY, so the redirect produces an
// EMPTY file (unmistakably not a valid archive) while leaving default-path
// callers (schedulers, cron) completely unaffected.

describe("flair backup — non-TTY stdout routes progress to stderr", () => {
  const CLI_SOURCE = join(import.meta.dirname, "..", "src", "cli.ts");
  // flair#3232: backup's admin-password requests go through the credential
  // guard, so the CLI reaches the mock server through a Harper-shaped front
  // (HTTP and ops ports held by one Harper-shaped process) that relays both
  // ports to it unchanged.
  const fronts = harperShapedFronts();

  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpDir();
  });

  afterEach(async () => {
    await fronts.stopAll();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  /** Spawn a process and return a promise that resolves with stdout/stderr/exitCode. */
  function spawnAsync(
    cmd: string,
    args: string[],
    opts: { env?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        env: { ...process.env, ...opts.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf-8")));
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf-8")));
      const timer = opts.timeoutMs
        ? setTimeout(() => { child.kill(); reject(new Error("timeout")); }, opts.timeoutMs)
        : null;
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr });
      });
      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
    });
  }

  it("writes archive to default path and progress to stderr when stdout is not a TTY (scheduler / flair#968 regression)", async () => {
    const srv = await startMockServer((req, body, res) => {
      if (req.method === "POST") return opsRes(body, res);
      if (req.url === "/Agent/") return jsonRes(res, 200, AGENTS);
      if (req.url?.startsWith("/Memory/?agentId=")) return jsonRes(res, 200, []);
      if (req.url?.startsWith("/Soul/?agentId=")) return jsonRes(res, 200, []);
      jsonRes(res, 404, { error: "not found" });
    });

    const front = await fronts.pair(srv.url, srv.url);
    const r = await spawnAsync("bun", [CLI_SOURCE, "backup", "--url", front.url], {
      env: { FLAIR_ADMIN_PASS: "test-dummy", FLAIR_OPS_TARGET: front.opsUrl, HOME: tmpHome },
      timeoutMs: 10_000,
    });

    await stopServer(srv.server);

    // Must succeed — this is the legitimate scheduler case.
    expect(r.exitCode).toBe(0);

    // stdout must be empty — progress went to stderr.
    expect(r.stdout.trim()).toBe("");

    // stderr must contain the progress report.
    expect(r.stderr).toContain("Backup complete");
    expect(r.stderr).toContain("Agents");

    // Archive must exist at the default path, with its digest sidecar (#2664).
    const backupsDir = join(tmpHome, ".flair", "backups");
    const files = readdirSync(backupsDir).sort();
    expect(files.length).toBe(2);
    expect(files[0]).toMatch(/^flair-backup-/);
    expect(files[1]).toBe(`${files[0]}.sha256`);

    const archive = JSON.parse(readFileSync(join(backupsDir, files[0]), "utf-8"));
    expect(archive.version).toBe(1);
    expect(Array.isArray(archive.agents)).toBe(true);
  });

  it("writes archive to --output path and progress to stderr when stdout is not a TTY", async () => {
    const srv = await startMockServer((req, body, res) => {
      if (req.method === "POST") return opsRes(body, res);
      if (req.url === "/Agent/") return jsonRes(res, 200, AGENTS);
      if (req.url?.startsWith("/Memory/?agentId=")) return jsonRes(res, 200, []);
      if (req.url?.startsWith("/Soul/?agentId=")) return jsonRes(res, 200, []);
      jsonRes(res, 404, { error: "not found" });
    });

    const outputPath = join(tmpHome, "my-backup.json");
    const front = await fronts.pair(srv.url, srv.url);
    const r = await spawnAsync("bun", [CLI_SOURCE, "backup", "--url", front.url, "--output", outputPath], {
      env: { FLAIR_ADMIN_PASS: "test-dummy", FLAIR_OPS_TARGET: front.opsUrl, HOME: tmpHome },
      timeoutMs: 10_000,
    });

    await stopServer(srv.server);

    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("");
    expect(r.stderr).toContain("Backup complete");

    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(`${outputPath}.sha256`)).toBe(true);
    const archive = JSON.parse(readFileSync(outputPath, "utf-8"));
    expect(archive.version).toBe(1);
  });
});
