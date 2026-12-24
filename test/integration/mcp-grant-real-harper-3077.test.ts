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
import { grantMcpClient, readMcpClientManifest, revokeMcpClient, type McpClientManifestEntry } from "../../src/cli.ts";
import { prepareAgentRemoval, removeAgentViaAdminMutation } from "../../src/lib/agent-creation.ts";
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
      httpUrl: harper.httpURL,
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

  test("(t) a removal that names a public key deletes only a row with that key", async () => {
    const id = "client-key-bound";
    await seedAgent(id);
    const target = { httpUrl: harper.httpURL, opsUrl: harper.opsURL, adminUser: harper.admin.username, adminPass: harper.admin.password };
    const prepared = await prepareAgentRemoval(target, id);
    if (prepared.kind !== "prepared") throw new Error(`prepare answered ${JSON.stringify(prepared)}`);
    // The version is right both times, so only the key decides.
    expect(await removeAgentViaAdminMutation(target, id, prepared.version, "another-public-key")).toMatchObject({ kind: "refused", status: 409, code: "stored_row_changed" });
    expect((await readAgent(id)).map((row) => row.publicKey)).toEqual(["existing-public-key"]);
    expect(await removeAgentViaAdminMutation(target, id, prepared.version, "existing-public-key")).toEqual({ kind: "deleted" });
    expect(await readAgent(id)).toHaveLength(0);
  }, 60_000);

  test("(i) a manifest write failure after the create rolls the row back through the command", async () => {
    const client = "client-b";

    // The command sends through its guard, which reads globalThis.fetch at send
    // time: record every /AgentAdminMutation answer and delegate everything else.
    const seen: Array<{ op?: string; status: number }> = [];
    const realFetch = globalThis.fetch;
    const recordingFetch = (async (url: any, init?: RequestInit) => {
      const res = await realFetch(url, init);
      if (String(url).endsWith("/AgentAdminMutation")) {
        seen.push({ op: JSON.parse(String(init?.body ?? "{}")).op, status: res.status });
      }
      return res;
    }) as typeof fetch;
    globalThis.fetch = recordingFetch;
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name: client,
          keysDir,
          manifestPath,
          issuer: ISSUER,
          opsPortOrUrl: harper.opsURL,
          httpUrl: harper.httpURL,
          adminUser: harper.admin.username,
          adminPass: harper.admin.password,
        },
        { manifestFileOps: { renameSync: () => { throw new Error("simulated manifest rename failure"); } } },
      );
    } catch (error) {
      thrown = error as Error;
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(thrown).toBeDefined();
    expect(seen).toEqual([
      { op: "prepare", status: 200 },
      { op: "insertAgent", status: 200 },
      { op: "remove", status: 200 },
    ]);
    expect(thrown!.message).toContain("was deleted");
    expect(thrown!.message).toContain("its key files were removed");
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${client}.pub`))).toBe(false);
    expect(await readAgent(client)).toHaveLength(0);
  }, 60_000);

  test.each(["promoted", "re-created"] as const)("(o) a row %s between the create and its rollback survives, and both key files are kept", async (change) => {
    const client = `client-${change}`;
    const removals: Array<{ status: number; body: unknown }> = [];
    const realFetch = globalThis.fetch;
    // The other administrator acts after the create is answered and before the rollback reaches the server.
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const rollback = String(url).endsWith("/AgentAdminMutation") && JSON.parse(String(init?.body ?? "{}")).op === "remove";
      if (rollback && change === "promoted") {
        await ops({ operation: "update", table: "Agent", records: [{ id: client, defaultTrustTier: "endorsed" }] });
      } else if (rollback) {
        await ops({ operation: "delete", table: "Agent", ids: [client] });
        await seedAgent(client);
      }
      const res = await realFetch(url, init);
      if (rollback) removals.push({ status: res.status, body: await res.clone().json() });
      return res;
    }) as typeof fetch;
    let thrown: Error | undefined;
    try {
      await grantMcpClient({
        name: client, keysDir, manifestPath, issuer: ISSUER,
        opsPortOrUrl: harper.opsURL, httpUrl: harper.httpURL,
        adminUser: harper.admin.username, adminPass: harper.admin.password,
      }, { manifestFileOps: { renameSync: () => { throw new Error("simulated manifest rename failure"); } } });
    } catch (error) {
      thrown = error as Error;
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(removals).toEqual([{ status: 409, body: { error: "stored_row_changed" } }]);
    expect(thrown?.message).toContain("the row changed after this grant created it, so it was not deleted");
    const grantKey = readFileSync(join(keysDir, `${client}.pub`)).toString("base64url");
    const [row] = await readAgent(client);
    if (change === "promoted") expect(row).toMatchObject({ publicKey: grantKey, defaultTrustTier: "endorsed" });
    else expect(row?.publicKey).toBe("existing-public-key");
    expect(existsSync(join(keysDir, `${client}.key`))).toBe(true);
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
          httpUrl: harper.httpURL,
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

  /** Grant `name` with an entry that records `issuer`. */
  async function grantFor(name: string, issuer: string): Promise<McpClientManifestEntry> {
    const { entry } = await grantMcpClient({
      name, keysDir, manifestPath, issuer,
      opsPortOrUrl: harper.opsURL, httpUrl: harper.httpURL,
      adminUser: harper.admin.username, adminPass: harper.admin.password,
    });
    return entry;
  }

  /** Run the built `flair mcp revoke`; `--issuer` names a stub that only answers the command's surface check. */
  async function revokeCli(name: string, ...args: string[]): Promise<RunResult> {
    const surface = createServer((_req, res) => {
      const issuer = `http://127.0.0.1:${(surface.address() as AddressInfo).port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        issuer, token_endpoint: `${issuer}/oauth/mcp/token`,
        client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
      }));
    });
    await new Promise<void>((resolve) => surface.listen(0, "127.0.0.1", resolve));
    try {
      return await runCli([
        "mcp", "revoke", name,
        "--issuer", `http://127.0.0.1:${(surface.address() as AddressInfo).port}`,
        "--manifest", manifestPath,
        "--admin-pass", harper.admin.password, "--admin-user", harper.admin.username,
        "--ops-port", new URL(harper.opsURL).port,
        ...args,
      ], { HOME: rootDir });
    } finally {
      await new Promise<void>((resolve) => surface.close(() => resolve()));
    }
  }

  const localState = (entry: McpClientManifestEntry) => ({
    key: existsSync(entry.keyFile), pub: existsSync(entry.pubKeyFile),
    entry: readMcpClientManifest(manifestPath).some((e) => e.name === entry.name),
  });
  const KEPT = { key: true, pub: true, entry: true };
  const GONE = { key: false, pub: false, entry: false };

  test("(p) mcp revoke deletes the row, then the key files and the manifest entry", async () => {
    const entry = await grantFor("client-revoke", ISSUER);
    const run = await revokeCli("client-revoke");
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("(server-side Agent record deleted and local keys removed).");
    expect(run.stdout).toContain("Memory and Soul rows stored under 'client-revoke' were not removed.");
    expect(run.stdout).not.toContain("could not be compared");
    expect(await readAgent("client-revoke")).toHaveLength(0);
    expect((await fetch(`${harper.httpURL}/MCPClientMetadata/client-revoke`, { signal: AbortSignal.timeout(15_000) })).status).toBe(404);
    expect(localState(entry)).toEqual(GONE);
  }, 60_000);

  test("(q) mcp revoke does not delete a row that holds another public key", async () => {
    const entry = await grantFor("client-other-key", ISSUER);
    await ops({ operation: "delete", table: "Agent", ids: ["client-other-key"] });
    await seedAgent("client-other-key");
    const run = await revokeCli("client-other-key");
    expect(run.code, run.stderr).toBe(1);
    expect(run.stderr).toContain("or it holds another public key than this client's (");
    expect((await readAgent("client-other-key"))[0]?.publicKey).toBe("existing-public-key");
    expect(localState(entry)).toEqual(KEPT);
  }, 60_000);

  test("(r) a row changed between the preparation and the removal survives, and a second run deletes it", async () => {
    const entry = await grantFor("client-raced", ISSUER);
    const params = {
      name: "client-raced", manifestPath, opsPortOrUrl: Number(new URL(harper.opsURL).port), httpUrl: harper.httpURL,
      adminUser: harper.admin.username, adminPass: harper.admin.password,
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      if (String(url).endsWith("/AgentAdminMutation") && JSON.parse(String(init?.body)).op === "remove") {
        await ops({ operation: "update", table: "Agent", records: [{ id: "client-raced", status: "deactivated" }] });
      }
      return realFetch(url, init);
    }) as typeof fetch;
    let thrown: Error | undefined;
    try {
      await revokeMcpClient(params);
    } catch (error) {
      thrown = error as Error;
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(thrown?.message).toContain("The row changed while this command ran");
    expect((await readAgent("client-raced"))[0]?.status).toBe("deactivated");
    expect(localState(entry)).toEqual(KEPT);

    expect((await revokeMcpClient(params)).outcome).toBe("deleted");
    expect(await readAgent("client-raced")).toHaveLength(0);
    expect(localState(entry)).toEqual(GONE);
  }, 60_000);

  test("(s) an absent row finishes the local cleanup only where the instance publishes the entry's issuer", async () => {
    const served = (await (await fetch(`${harper.httpURL}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(15_000) })).json() as { issuer: string }).issuer;
    const own = await grantFor("client-own-issuer", served);
    const other = await grantFor("client-other-issuer", ISSUER);
    await ops({ operation: "delete", table: "Agent", ids: [own.agentId, other.agentId] });

    const refused = await revokeCli("client-other-issuer");
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.stderr).toContain(`that instance publishes ${served} as its issuer, not ${ISSUER}.`);
    expect(localState(other)).toEqual(KEPT);

    const finished = await revokeCli("client-own-issuer");
    expect(finished.code, finished.stderr).toBe(0);
    expect(finished.stdout.trim()).toBe(
      `Agent 'client-own-issuer' does not exist on ${new URL(harper.httpURL).origin}; nothing was deleted there. Local cleanup finished.`,
    );
    expect(localState(own)).toEqual(GONE);
  }, 60_000);
});
