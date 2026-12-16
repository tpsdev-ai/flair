// mcp-grant-real-harper-3077.test.ts — flair#3077 slice C, against a REAL
// Harper: `grantMcpClient` inserts the Agent row through the operations API
// and the instance then serves the client's CIMD metadata. The test reads back
// the inserted row's id, name, kind, type, status, displayName, publicKey,
// admin, defaultTrustTier, runtime and createdAt, and the served document's
// client_id, client_name and jwks key.
//
// Build prerequisite: dist/resources/*.js and dist/cli.js (`bun run build`).
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";
import { grantMcpClient } from "../../src/cli.ts";
import { isDeleteCall } from "../helpers/mcp-rollback-deletes.ts";

const ISSUER = "https://agent-a.example.test";
const CLIENT = "client-a";
const CLI = join(process.cwd(), "dist", "cli.js");

interface RunResult { code: number | null; stdout: string; stderr: string }

/** Run the real built CLI with the given environment overrides and no
 *  inherited FLAIR_* target, so the caller controls exactly which instance
 *  the command addresses. */
function runCli(args: string[], env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const childEnv: Record<string, string> = { ...process.env as Record<string, string>, ...env, NO_COLOR: "1" };
    for (const name of ["FLAIR_URL", "FLAIR_OPS_PORT", "FLAIR_TARGET", "FLAIR_OPS_TARGET", "FLAIR_ADMIN_PASS", "FLAIR_ADMIN_USER", "FLAIR_TOKEN", "FLAIR_AGENT_ID"]) {
      if (!(name in env)) delete childEnv[name];
    }
    const child = spawn(nodeBin({ env: childEnv }), [CLI, ...args], { env: childEnv, timeout: 20_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function assertOwnInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} / ${h.opsURL} is not an instance this test started`);
  }
}

let harper: HarperInstance;
let rootDir: string;
let keysDir: string;
let manifestPath: string;

async function ops(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({ database: "flair", ...op }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation} returned ${res.status}: ${text.slice(0, 300)}`).toBeLessThan(300);
  return text.length ? JSON.parse(text) : null;
}

const AGENT_ATTRS = [
  "id",
  "name",
  "kind",
  "type",
  "status",
  "displayName",
  "publicKey",
  "admin",
  "defaultTrustTier",
  "runtime",
  "createdAt",
];

async function readAgent(id: string): Promise<any[]> {
  return ops({
    operation: "search_by_value",
    table: "Agent",
    search_attribute: "id",
    search_value: id,
    get_attributes: AGENT_ATTRS,
  });
}

/** Seed an Agent row this test owns, so a grant must neither reuse nor delete it. */
async function seedAgent(id: string): Promise<void> {
  await ops({
    operation: "insert",
    table: "Agent",
    records: [{
      id,
      name: id,
      kind: "agent",
      type: "agent",
      status: "active",
      displayName: id,
      publicKey: "existing-public-key",
      admin: false,
      defaultTrustTier: "unverified",
      runtime: "headless",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
  });
}

beforeAll(async () => {
  harper = await startHarper({ serverEnv: { FLAIR_MCP_ISSUER: ISSUER } });
  assertOwnInstance(harper);
  rootDir = mkdtempSync(join(tmpdir(), "flair-3077c-"));
  keysDir = join(rootDir, "keys");
  manifestPath = join(rootDir, "mcp-clients.json");
}, 180_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3077 slice C — mcp grant against a real Harper", () => {
  test("(h) the inserted Agent row carries the fields the test reads and the instance serves the client's metadata", async () => {
    const { entry } = await grantMcpClient({
      name: CLIENT,
      keysDir,
      manifestPath,
      issuer: ISSUER,
      opsPortOrUrl: harper.opsURL,
      adminUser: harper.admin.username,
      adminPass: harper.admin.password,
    });
    expect(entry.clientId).toBe(`${ISSUER}/MCPClientMetadata/${CLIENT}`);

    const publicKey = readFileSync(join(keysDir, `${CLIENT}.pub`)).toString("base64url");

    // schemas/agent.graphql: name/publicKey/createdAt are String!; the rest are
    // the grant's own values for id, kind, type, status, displayName, admin,
    // defaultTrustTier and runtime.
    const rows = await ops({
      operation: "search_by_value",
      table: "Agent",
      search_attribute: "id",
      search_value: CLIENT,
      get_attributes: [
        "id",
        "name",
        "kind",
        "type",
        "status",
        "displayName",
        "publicKey",
        "admin",
        "defaultTrustTier",
        "runtime",
        "createdAt",
      ],
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toBe(CLIENT);
    expect(row.name).toBe(CLIENT);
    expect(row.kind).toBe("agent");
    expect(row.type).toBe("agent");
    expect(row.status).toBe("active");
    expect(row.displayName).toBe(CLIENT);
    expect(row.publicKey).toBe(publicKey);
    expect(row.admin).toBe(false);
    expect(row.defaultTrustTier).toBe("unverified");
    expect(row.runtime).toBe("headless");
    expect(typeof row.createdAt).toBe("string");

    const res = await fetch(`${harper.httpURL}/MCPClientMetadata/${CLIENT}`);
    expect(res.status).toBe(200);
    const doc: any = await res.json();
    expect(doc.client_id).toBe(`${ISSUER}/MCPClientMetadata/${CLIENT}`);
    expect(doc.client_name).toBe(CLIENT);
    expect(doc.jwks.keys).toHaveLength(1);
    expect(doc.jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", x: publicKey });
  }, 60_000);

  test("(i) a manifest write failure after the insert deletes the Agent and removes its key files", async () => {
    const client = "client-b";
    const occupied = join(rootDir, "manifest-parent");
    writeFileSync(occupied, "occupied");
    const failingManifest = join(occupied, "mcp-clients.json");

    const seen: Array<{ operation: string; status: number; sql?: string }> = [];
    const recordingFetch = (async (url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const res = await fetch(url, init);
      seen.push({ operation: body.operation, status: res.status, sql: body.sql });
      return res;
    }) as typeof fetch;

    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath: failingManifest,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
        },
        { fetchImpl: recordingFetch },
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    expect(seen.find((s) => s.operation === "insert")).toMatchObject({ operation: "insert", status: 200 });
    expect(seen.find((s) => s.operation === "sql" && /^\s*DELETE\s/i.test(String(s.sql ?? "")))?.status).toBe(200);
    expect(thrown!.message).toContain("was deleted");
    expect(thrown!.message).toContain("its key files were removed");
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(false);

    const rows = await ops({
      operation: "search_by_value",
      table: "Agent",
      search_attribute: "id",
      search_value: client,
      get_attributes: ["id"],
    });
    expect(rows).toHaveLength(0);
  }, 60_000);

  test("(j) a failed existence lookup refuses the grant and leaves the existing Agent row untouched", async () => {
    const client = "client-lookup-fail";
    await seedAgent(client);
    const before = await readAgent(client);
    expect(before).toHaveLength(1);

    const seen: string[] = [];
    const lookupFails = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      seen.push(body.operation);
      if (body.operation === "search_by_value") return new Response("lookup unavailable", { status: 503 });
      throw new Error(`unexpected ${body.operation} request after a failed lookup`);
    }) as typeof fetch;

    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
        },
        { fetchImpl: lookupFails },
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("status 503");
    expect(thrown!.message).toContain(client);
    expect(thrown!.message).toContain("refusing the grant before any key or Agent record write");
    expect(seen).toEqual(["search_by_value"]);
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(false);
    expect(await readAgent(client)).toEqual(before);
  }, 60_000);

  test("(k) an unacknowledged insert sends no delete and keeps the existing Agent row and the keys", async () => {
    const client = "client-unack-insert";
    await seedAgent(client);
    const before = await readAgent(client);
    expect(before).toHaveLength(1);

    const deletes: any[] = [];
    const insertFails = (async (url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.operation === "search_by_value") {
        // A successful answer that misses the seeded row: the grant proceeds
        // to the insert, which then fails without committing.
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (body.operation === "insert") return new Response("insert failed", { status: 500 });
      if (isDeleteCall(body)) {
        deletes.push(body);
        return fetch(url, init);
      }
      return fetch(url, init);
    }) as typeof fetch;

    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
          target: { port: new URL(harper.httpURL).port, opsPort: new URL(harper.opsURL).port },
        },
        { fetchImpl: insertFails },
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("outcome is unknown");
    expect(thrown!.message).toContain(
      `read the Agent row through this grant's operations endpoint ${harper.opsURL.replace(/\/$/, "")}/ (database 'flair', table 'Agent', id '${client}')`,
    );
    const pubKey = readFileSync(join(keysDir, `${client}.pub`)).toString("base64url");
    expect(thrown!.message).toContain(`id '${client}'`);
    expect(thrown!.message).toContain(`publicKey '${pubKey}'`);
    expect(thrown!.message).toContain(`this grant attempted to insert Agent id '${client}'`);
    expect(thrown!.message).toContain("keep this grant's key files");
    expect(thrown!.message).toContain("until the Agent row is confirmed absent");
    expect(thrown!.message).not.toContain("agent remove");
    expect(deletes).toHaveLength(0);
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(true);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(true);
    expect(await readAgent(client)).toEqual(before);
  }, 60_000);

  test("(l) a 2xx insert the real Harper reports as skipped sends no delete, keeps the keys and leaves the seeded Agent", async () => {
    const client = "client-real-skip";
    await seedAgent(client);
    const before = await readAgent(client);
    expect(before).toHaveLength(1);

    const occupied = join(rootDir, "manifest-parent-skip");
    writeFileSync(occupied, "occupied");
    const failingManifest = join(occupied, "mcp-clients.json");

    let insertBody: any = null;
    const deletes: any[] = [];
    const lookupMissesThenReal = (async (url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.operation === "search_by_value") {
        // Empty list through the injected seam: the grant proceeds to the real
        // insert, which Harper answers 2xx with the id skipped (row exists).
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (isDeleteCall(body)) deletes.push(body);
      const res = await fetch(url, init);
      if (body.operation === "insert") insertBody = await res.clone().json().catch(() => null);
      return res;
    }) as typeof fetch;

    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath: failingManifest,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
        },
        { fetchImpl: lookupMissesThenReal },
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    expect(insertBody?.skipped_hashes).toEqual([client]);
    expect(thrown!.message).toContain("outcome is unknown");
    expect(deletes).toHaveLength(0);
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(true);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(true);
    expect(await readAgent(client)).toEqual(before);
  }, 60_000);

  test("(o) a row whose public key changed before the rollback delete survives with its new key and the keys are kept", async () => {
    const client = "client-key-swap";
    const occupied = join(rootDir, "manifest-parent-swap");
    writeFileSync(occupied, "occupied");
    const failingManifest = join(occupied, "mcp-clients.json");
    const NEW_KEY = "replacement-public-key";
    // Recorded after the request completes: the forwarded delete's actual HTTP
    // status and a parsed clone of its body.
    const deletes: Array<{ sql: string; status: number; body: unknown }> = [];
    const swapThenForward = (async (url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.operation === "sql" && isDeleteCall(body)) {
        // The row's public key changes before this delete reaches the server.
        const updated = await ops({
          operation: "sql",
          sql: `UPDATE flair.Agent SET publicKey = '${NEW_KEY}' WHERE id = '${client}'`,
        });
        expect(updated).not.toBeNull();
      }
      const res = await fetch(url, init);
      if (isDeleteCall(body)) {
        // A parse failure stays a failure: this observer substitutes nothing.
        const parsed: unknown = await res.clone().json();
        deletes.push({ sql: String(body.sql ?? ""), status: res.status, body: parsed });
      }
      return res;
    }) as typeof fetch;

    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath: failingManifest,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
        },
        { fetchImpl: swapThenForward },
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    const rows = await readAgent(client);
    expect(rows).toHaveLength(1);
    expect(rows[0].publicKey).toBe(NEW_KEY);
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(true);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(true);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].status).toBe(200);
    const deleteBody = deletes[0].body as Record<string, unknown> | null;
    expect(deleteBody).not.toBeNull();
    expect(Array.isArray(deleteBody!.deleted_hashes)).toBe(true);
    expect(deleteBody!.deleted_hashes).toEqual([]);
    expect(Array.isArray(deleteBody!.skipped_hashes)).toBe(true);
    expect(deleteBody!.skipped_hashes).toEqual([]);
    expect(Object.keys(deleteBody!)).not.toContain("error");
    const insertedKey = readFileSync(join(keysDir, `${client}.pub`)).toString("base64url");
    expect(deletes[0].sql).toContain(`id = '${client}'`);
    expect(deletes[0].sql).toContain(`publicKey = '${insertedKey}'`);
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).toContain("reconciliation is needed");
  }, 60_000);

  test("(m) the `FLAIR_URL`-bound `flair agent show --json` command reads the grant's instance, not the default one", async () => {
    const client = "client-advice-show";
    await seedAgent(client);
    const [row] = await readAgent(client);
    expect(row?.publicKey).toBe("existing-public-key");

    // A distinct default instance target in an isolated HOME: a local server
    // that answers 404, so a command that resolved the default target would
    // not see the row the grant's advice is about.
    const other = createServer((_req, res) => {
      res.statusCode = 404;
      res.end("not this instance");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherPort = (other.address() as AddressInfo).port;
    const cliHome = mkdtempSync(join(tmpdir(), "flair-3077c-home-"));
    mkdirSync(join(cliHome, ".flair"), { recursive: true });
    writeFileSync(join(cliHome, ".flair", "config.yaml"), `port: ${otherPort}\n`);
    try {
      const bound = await runCli(["agent", "show", client, "--json"], {
        HOME: cliHome,
        FLAIR_URL: harper.httpURL,
        FLAIR_ADMIN_USER: harper.admin.username,
        FLAIR_ADMIN_PASS: harper.admin.password,
      });
      expect(bound.code, bound.stderr).toBe(0);
      expect(JSON.parse(bound.stdout).publicKey).toBe(row.publicKey);

      const unbound = await runCli(["agent", "show", client, "--json"], {
        HOME: cliHome,
        FLAIR_ADMIN_USER: harper.admin.username,
        FLAIR_ADMIN_PASS: harper.admin.password,
      });
      expect(unbound.code).not.toBe(0);
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
      rmSync(cliHome, { recursive: true, force: true });
    }
  }, 60_000);

  test("(n) a mismatched explicit --port/--ops-port pair refuses the grant before any key or Agent write", async () => {
    const name = "client-mismatch";
    const wrongPort = String(Number(new URL(harper.httpURL).port) + 1);
    const issuerServer = createServer((req, res) => {
      if (req.url?.startsWith("/.well-known/oauth-authorization-server")) {
        const issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer,
          token_endpoint: `${issuer}/oauth/mcp/token`,
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: ["none"],
        }));
        return;
      }
      res.statusCode = 404;
      res.end("not the issuer");
    });
    await new Promise<void>((resolve) => issuerServer.listen(0, "127.0.0.1", resolve));
    const issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
    try {
      const run = await runCli([
        "mcp", "grant", name,
        "--issuer", issuer,
        "--keys-dir", keysDir,
        "--manifest", manifestPath,
        "--admin-pass", harper.admin.password,
        "--admin-user", harper.admin.username,
        "--port", wrongPort,
        "--ops-port", new URL(harper.opsURL).port,
      ], { HOME: rootDir });

      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toContain("do not name one instance");
      expect(run.stderr).toContain("refusing the grant before any key or Agent record write");
      expect(run.stderr).not.toContain("OAuth surface");
      expect(existsSync(join(keysDir, `${name}.key`))).toBe(false);
      expect(existsSync(join(keysDir, `${name}.pub`))).toBe(false);
      const rows = await ops({
        operation: "search_by_value",
        table: "Agent",
        search_attribute: "id",
        search_value: name,
        get_attributes: ["id"],
      });
      expect(rows).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => issuerServer.close(() => resolve()));
    }
  }, 60_000);
});
