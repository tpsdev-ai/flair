/**
 * agent-remove-and-grants.test.ts
 *
 * Tests for:
 *   1. flair grant — create MemoryGrant record
 *   2. flair revoke — delete MemoryGrant record
 *
 * `flair agent remove` itself is covered end to end, through the real command,
 * by test/unit-isolated/agent-remove-soul-cleanup-2351.test.ts (scan order,
 * owner checks, the purge, the Soul deletes and rescan, the pointer-row scan,
 * the version-bound removal, the key files and --keep-keys, and the success
 * line). The copied flow that used to live here is gone.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `flair-rmgrant-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

// ─── Inline grant/revoke logic ────────────────────────────────────────────────

async function runGrant(opts: {
  fromAgent: string;
  toAgent: string;
  scope: string;
  opsPort: number;
  adminPass: string;
}): Promise<{ grantId: string; alreadyExists: boolean }> {
  const { fromAgent, toAgent, scope, opsPort, adminPass } = opts;
  const auth = `Basic ${Buffer.from(`admin:${adminPass}`).toString("base64")}`;
  const grantId = `${fromAgent}:${toAgent}`;

  const res = await fetch(`http://127.0.0.1:${opsPort}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth },
    body: JSON.stringify({
      operation: "insert",
      database: "flair",
      table: "MemoryGrant",
      records: [{ id: grantId, ownerId: fromAgent, granteeId: toAgent, scope, createdAt: new Date().toISOString() }],
    }),
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 409 || text.includes("duplicate")) return { grantId, alreadyExists: true };
    throw new Error(`grant failed (${res.status}): ${text}`);
  }
  return { grantId, alreadyExists: false };
}

async function runRevoke(opts: {
  fromAgent: string;
  toAgent: string;
  opsPort: number;
  adminPass: string;
}): Promise<{ revoked: boolean; notFound: boolean }> {
  const { fromAgent, toAgent, opsPort, adminPass } = opts;
  const auth = `Basic ${Buffer.from(`admin:${adminPass}`).toString("base64")}`;
  const grantId = `${fromAgent}:${toAgent}`;

  const res = await fetch(`http://127.0.0.1:${opsPort}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth },
    body: JSON.stringify({ operation: "delete", database: "flair", table: "MemoryGrant", ids: [grantId] }),
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 404 || text.includes("not found")) return { revoked: false, notFound: true };
    throw new Error(`revoke failed (${res.status}): ${text}`);
  }
  return { revoked: true, notFound: false };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("flair grant", () => {
  let tmpDir: string;
  let opsServer: { server: Server; url: string; port: number };
  let requests: Array<{ body: any; authHeader: string }>;

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    requests = [];
    opsServer = await startMockServer((req, body, res) => {
      let parsed: any = {};
      try { parsed = JSON.parse(body); } catch {}
      requests.push({ body: parsed, authHeader: req.headers.authorization ?? "" });
      jsonRes(res, 200, { inserted_hashes: 1 });
    });
  });

  afterEach(async () => {
    await stopServer(opsServer.server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inserts MemoryGrant record with correct fields", async () => {
    const result = await runGrant({
      fromAgent: "flint",
      toAgent: "kern",
      scope: "read",
      opsPort: opsServer.port,
      adminPass: "test123",
    });

    expect(result.grantId).toBe("flint:kern");
    expect(result.alreadyExists).toBe(false);

    const req = requests[0];
    expect(req.body.operation).toBe("insert");
    expect(req.body.table).toBe("MemoryGrant");
    expect(req.body.records[0].id).toBe("flint:kern");
    expect(req.body.records[0].ownerId).toBe("flint");
    expect(req.body.records[0].granteeId).toBe("kern");
    expect(req.body.records[0].scope).toBe("read");
  });

  it("supports custom scope", async () => {
    await runGrant({ fromAgent: "flint", toAgent: "kern", scope: "search", opsPort: opsServer.port, adminPass: "test123" });
    expect(requests[0].body.records[0].scope).toBe("search");
  });

  it("uses Basic auth", async () => {
    await runGrant({ fromAgent: "flint", toAgent: "kern", scope: "read", opsPort: opsServer.port, adminPass: "grantpass" });
    const decoded = Buffer.from(requests[0].authHeader.replace("Basic ", ""), "base64").toString();
    expect(decoded).toBe("admin:grantpass");
  });

  it("handles 409 duplicate gracefully", async () => {
    await stopServer(opsServer.server);
    opsServer = await startMockServer((_req, _body, res) => jsonRes(res, 409, { error: "duplicate" }));

    const result = await runGrant({ fromAgent: "flint", toAgent: "kern", scope: "read", opsPort: opsServer.port, adminPass: "test123" });
    expect(result.alreadyExists).toBe(true);
  });
});

describe("flair revoke", () => {
  let tmpDir: string;
  let opsServer: { server: Server; url: string; port: number };
  let requests: Array<{ body: any }>;

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    requests = [];
    opsServer = await startMockServer((req, body, res) => {
      let parsed: any = {};
      try { parsed = JSON.parse(body); } catch {}
      requests.push({ body: parsed });
      jsonRes(res, 200, { deleted_hashes: 1 });
    });
  });

  afterEach(async () => {
    await stopServer(opsServer.server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("deletes MemoryGrant with correct id", async () => {
    const result = await runRevoke({ fromAgent: "flint", toAgent: "kern", opsPort: opsServer.port, adminPass: "test123" });

    expect(result.revoked).toBe(true);
    expect(requests[0].body.operation).toBe("delete");
    expect(requests[0].body.table).toBe("MemoryGrant");
    expect(requests[0].body.ids).toContain("flint:kern");
  });

  it("handles 404 not found gracefully", async () => {
    await stopServer(opsServer.server);
    opsServer = await startMockServer((_req, _body, res) => jsonRes(res, 404, { error: "not found" }));

    const result = await runRevoke({ fromAgent: "flint", toAgent: "kern", opsPort: opsServer.port, adminPass: "test123" });
    expect(result.notFound).toBe(true);
    expect(result.revoked).toBe(false);
  });
});
