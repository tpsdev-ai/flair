// mcp-principal-status.test.ts — the native /mcp path checks the mapped
// principal's status on every tool call dispatched through the credential
// mapping, the same rule the Ed25519 path applies.
//
// A token's subject resolves to a principal through Credential(kind:"idp"). That
// principal must exist and be active each time a tool call is dispatched through
// the mapping — not only when the token was minted. Deactivating a principal
// therefore refuses the tokens it already holds, on every tool, with an error
// that names the principal and the operator's remedy; reactivating it restores
// access for a token that is still valid; other principals are unaffected. The
// mapping credential's lastUsedAt moves only after a tool has run.
//
// Harness: an ephemeral Harper with MCP OAuth on and a pinned issuer. A signing
// key we control is seeded into oauth.harper_oauth_mcp_keys (the table
// withMCPAuth verifies against), so tokens are minted here with `jose`
// (the pattern of mcp-audience-binding-igmt.test.ts). Subjects are linked to
// principals with provisionIdpIdentityMapping, the function `flair mcp enable`
// uses, and a principal is deactivated with the same Agent update
// `flair principal disable` sends.
//
// The case where the principal's status cannot be read is covered in
// test/unit/mcp-handler.test.ts; this harness does not inject read failures.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { SignJWT, importPKCS8 } from "jose";
import { tmpdir } from "node:os";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { provisionIdpIdentityMapping } from "../../src/lib/mcp-enable";

const ISSUER = "https://mcp-status-test.flair.internal";
const RESOURCE = `${ISSUER}/mcp`;
const KID = "principal-status-test-key";
const sfx = Date.now().toString(36);

// C: the principal that is deactivated and reactivated. It also holds an
// Ed25519 key, so the REST path can be checked against the same record.
const C = { id: `mcpstatus-c-${sfx}`, sub: `idp-sub-c-${sfx}` };
// D: stays active throughout.
const D = { id: `mcpstatus-d-${sfx}`, sub: `idp-sub-d-${sfx}` };
// L: a principal record with no `status` field (a missing status counts as active).
const L = { id: `mcpstatus-l-${sfx}`, sub: `idp-sub-l-${sfx}` };
// U: a Harper user with an active flair principal and Credential mapping, so
// a tool call normally runs. The package's user lookup reads the user's status
// before flair's handler.
const U = { id: `mcpstatus-u-agent-${sfx}`, sub: `mcpstatus-u-${sfx}` };
const U_PASSWORD = "fixture-inactive-user-pass";

let harper: HarperInstance;
let privateKeyPem: string;
const cKeys = nacl.sign.keyPair();

function basicHeader(): string {
  return "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");
}

async function adminOp(op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader() },
    body: JSON.stringify(op),
  });
}

async function expectOk(res: Response, what: string): Promise<void> {
  const text = await res.text();
  expect(res.status, `${what} returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
}

async function mintToken(sub: string): Promise<string> {
  const key = await importPKCS8(privateKeyPem, "RS256");
  // The scopes of every tool tools/list returns (flair#3076).
  return new SignJWT({ client_id: "principal-status-client", scope: "memory:read memory:write principal:read" })
    .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);
}

let rpcId = 0;
async function mcp(token: string, method: string, params?: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  expect(res.status, `/mcp ${method} returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

const callTool = (token: string, name: string, args: Record<string, unknown>) =>
  mcp(token, "tools/call", { name, arguments: args });

async function setStatus(id: string, status: string): Promise<void> {
  // The update `flair principal disable` sends (src/commands/principal.ts).
  await expectOk(await adminOp({
    operation: "update", database: "flair", table: "Agent",
    records: [{ id, status, updatedAt: new Date().toISOString() }],
  }), `set ${id} status ${status}`);
}

/**
 * The rows an admin search returns. A failed read (non-2xx, a body that is not
 * JSON, or JSON that is not a list) throws, so "no row" holds only on a valid,
 * empty read.
 */
async function adminRows(op: Record<string, any>): Promise<any[]> {
  const res = await adminOp(op);
  const text = await res.text();
  if (!res.ok) throw new Error(`admin ${op.operation} ${op.table} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`admin ${op.operation} ${op.table} answered a body that is not JSON: ${text.slice(0, 300)}`);
  }
  if (!Array.isArray(body)) throw new Error(`admin ${op.operation} ${op.table} answered a non-list: ${text.slice(0, 300)}`);
  return body;
}

async function memoriesWithContent(content: string): Promise<any[]> {
  return adminRows({
    operation: "search_by_value", database: "flair", table: "Memory",
    search_attribute: "content", search_value: content, get_attributes: ["id", "agentId"],
  });
}

function ed25519Get(path: string): Promise<Response> {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${C.id}:${ts}:${nonce}:GET:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), cKeys.secretKey);
  return fetch(`${harper.httpURL}${path}`, {
    headers: { Authorization: `TPS-Ed25519 ${C.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}` },
  });
}

/** Minimal arguments that pass each tool's argument check. */
function argsFor(name: string, marker: string): Record<string, unknown> {
  switch (name) {
    case "memory_search": return { query: marker };
    case "memory_store": return { content: marker };
    case "memory_get":
    case "memory_delete":
    case "memory_basement":
    case "memory_restore":
    case "skill_get": return { id: `${marker}-id` };
    case "memory_update": return { id: `${marker}-id`, content: marker };
    case "record_usage": return { memoryId: `${marker}-id` };
    case "soul_get": return { key: "role" };
    case "soul_set": return { key: "role", value: marker };
    case "flair_workspace_set": return { ref: marker };
    case "flair_orgevent": return { kind: "note", summary: marker };
    case "skill_store": return { content: marker };
    case "skill_search": return { task: marker };
    case "attention": return { entity: marker };
    default: return {};
  }
}

let cToken: string;
let dToken: string;
let lToken: string;
let cMemoryId: string;
let toolNames: string[];

describe("native MCP checks the principal's status on every tool call dispatched through its credential mapping", () => {
  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    privateKeyPem = privateKey;

    harper = await startHarper({
      serverEnv: {
        FLAIR_MCP_OAUTH: "true",
        FLAIR_MCP_ISSUER: ISSUER,
        OAUTH_GITHUB_CLIENT_ID: "principal-status-client",
        OAUTH_GITHUB_CLIENT_SECRET: "principal-status-secret",
        OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
        // An empty value reads as unset: JIT must not be enabled for this boot.
        FLAIR_MCP_JIT_PROVISION: "",
      },
    });
    {
      // Talk only to this test's own ephemeral instance: loopback, the
      // OS-assigned ports it started on, never a production port, and a data
      // directory under the temp dir — checked before the first call.
      const http = new URL(harper.httpURL);
      const ops = new URL(harper.opsURL);
      for (const u of [http, ops]) {
        const port = Number(u.port);
        if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
          throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
        }
      }
      if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
        throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
      }
    }

    await expectOk(await adminOp({
      operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
      records: [{ kid: KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }],
    }), "seed signing key");

    const now = new Date().toISOString();
    await expectOk(await adminOp({
      operation: "insert", database: "flair", table: "Agent",
      records: [
        { id: C.id, name: C.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: Buffer.from(cKeys.publicKey).toString("base64"), createdAt: now, updatedAt: now },
        // D, L and U authenticate only with MCP tokens: a placeholder key, the
        // form the MCP provisioning path writes.
        { id: D.id, name: D.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: `mcp-oauth:${D.sub}`, createdAt: now, updatedAt: now },
        { id: L.id, name: L.id, kind: "agent", type: "agent", role: "agent", publicKey: `mcp-oauth:${L.sub}`, createdAt: now, updatedAt: now },
        { id: U.id, name: U.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: `mcp-oauth:${U.sub}`, createdAt: now, updatedAt: now },
      ],
    }), "seed principals");

    // provisionIdpIdentityMapping reads a numeric opsPortOrUrl as a port on
    // 127.0.0.1, where this ephemeral instance's own ops API answers.
    const opsPort = Number(new URL(harper.opsURL).port);
    expect(opsPort > 0 && harper.opsURL === `http://127.0.0.1:${opsPort}`, `ephemeral ops API ${harper.opsURL}`).toBe(true);
    for (const p of [C, D, L, U]) {
      await provisionIdpIdentityMapping({
        opsPortOrUrl: opsPort,
        adminUser: harper.admin.username,
        adminPass: harper.admin.password,
        principal: p.id,
        principalKind: "agent",
        idpProvider: "status-test-idp",
        idpSubject: p.sub,
      });
    }

    // Every token is minted now, while every principal is active.
    cToken = await mintToken(C.sub);
    dToken = await mintToken(D.sub);
    lToken = await mintToken(L.sub);

    const list = await mcp(cToken, "tools/list");
    toolNames = list.result.tools.map((t: any) => t.name);
    expect(toolNames.length, "tools/list returned the curated tools").toBeGreaterThan(10);
  }, 180_000);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
  }, 30_000);

  test("an active principal's token calls tools", async () => {
    const marker = `mcpstatus C own ${sfx}`;
    const stored = await callTool(cToken, "memory_store", { content: marker, visibility: "private" });
    expect(stored.error, JSON.stringify(stored.error)).toBeUndefined();
    expect(stored.result.isError, JSON.stringify(stored.result)).toBe(false);
    const rows = await memoriesWithContent(marker);
    expect(rows.map((r) => r.agentId)).toEqual([C.id]);
    cMemoryId = rows[0].id;

    const found = await callTool(cToken, "memory_search", { query: marker });
    expect(found.error, JSON.stringify(found.error)).toBeUndefined();
    expect(found.result.isError).toBe(false);

    const rest = await ed25519Get(`/Memory/${cMemoryId}`);
    await rest.arrayBuffer();
    expect(rest.status, "the Ed25519 path serves the same active principal").toBe(200);
  }, 60_000);

  test("a principal record with no status field is served", async () => {
    const res = await callTool(lToken, "memory_search", { query: "anything" });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result.isError).toBe(false);
  }, 30_000);

  test("the mapping credential's lastUsedAt moves after a tool has run, not after rejected arguments", async () => {
    const lastUsed = async (): Promise<string | undefined> => {
      const res = await adminOp({
        operation: "search_by_value", database: "flair", table: "Credential",
        search_attribute: "idpSubject", search_value: D.sub, get_attributes: ["id", "lastUsedAt", "status"],
      });
      const rows = (await res.json()) as any[];
      const active = rows.filter((r) => r.status !== "revoked");
      expect(active.length, JSON.stringify(rows)).toBe(1);
      return active[0].lastUsedAt;
    };
    const before = await lastUsed();
    const rejected = await callTool(dToken, "memory_search", {});
    expect(rejected.error?.code, JSON.stringify(rejected.error)).toBe(-32602);
    expect(await lastUsed(), "rejected arguments leave lastUsedAt unchanged").toBe(before);

    await new Promise((r) => setTimeout(r, 20));
    const served = await callTool(dToken, "memory_search", { query: "anything" });
    expect(served.error, JSON.stringify(served.error)).toBeUndefined();
    const after = await lastUsed();
    expect(typeof after).toBe("string");
    expect(Date.parse(after as string)).toBeGreaterThan(Date.parse(before ?? "1970-01-01T00:00:00Z"));
  }, 30_000);

  test("after the principal is deactivated, its already-minted token is refused on every tool, with the principal named and the remedy stated", async () => {
    await setStatus(C.id, "deactivated");
    const marker = `mcpstatus C after deactivation ${sfx}`;
    for (const name of toolNames) {
      const res = await callTool(cToken, name, argsFor(name, marker));
      expect(res.result, `${name}: must not run for a deactivated principal (${JSON.stringify(res.result)?.slice(0, 200)})`).toBeUndefined();
      expect(res.error?.code, `${name}: ${JSON.stringify(res.error)}`).toBe(-32001);
      expect(res.error?.message, name).toContain(`principal '${C.id}' is deactivated`);
      expect(res.error?.message, name).toContain(`set its status to "active"`);
    }
    expect(await memoriesWithContent(marker), "memory_store must not have written").toEqual([]);
  }, 120_000);

  test("the Ed25519 path refuses the same deactivated principal", async () => {
    const res = await ed25519Get(`/Memory/${cMemoryId}`);
    const body = await res.text();
    expect(res.status).toBe(401);
    expect(body).toContain("principal_deactivated");
  }, 30_000);

  test("a token minted after deactivation is refused too", async () => {
    const fresh = await mintToken(C.sub);
    const res = await callTool(fresh, "memory_search", { query: "anything" });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32001);
    expect(res.error?.message).toContain(`principal '${C.id}' is deactivated`);
  }, 30_000);

  test("another principal that is still active is unaffected", async () => {
    const res = await callTool(dToken, "memory_search", { query: "anything" });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result.isError).toBe(false);
  }, 30_000);

  test("reactivating the principal restores its token", async () => {
    await setStatus(C.id, "active");
    const res = await callTool(cToken, "memory_search", { query: `mcpstatus C own ${sfx}` });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result.isError).toBe(false);
  }, 30_000);

  test("an inactive Harper user's token is refused 401 before its mapped credential is used", async () => {
    // Positive control: while the user is active the token passes the user
    // lookup and reaches flair, where the mapped principal's memory_store
    // succeeds. That makes the 401 below the user-status refusal, not a bad
    // token or a missing /mcp route.
    await expectOk(await adminOp({
      operation: "add_user", username: U.sub, password: U_PASSWORD, role: "super_user", active: true,
    }), "seed active Harper user");
    const token = await mintToken(U.sub);
    const credentialRows = () => adminRows({
      operation: "search_by_value", database: "flair", table: "Credential",
      search_attribute: "idpSubject", search_value: U.sub, get_attributes: ["id", "lastUsedAt", "status"],
    });
    const beforeMarker = `mcpstatus U active ${sfx}`;
    const before = await callTool(token, "memory_store", { content: beforeMarker, visibility: "private" });
    expect(before.error, JSON.stringify(before.error)).toBeUndefined();
    expect(before.result.isError, JSON.stringify(before.result)).toBe(false);
    const beforeRows = await memoriesWithContent(beforeMarker);
    expect(beforeRows.map((r) => r.agentId)).toEqual([U.id]);

    const activeCredential = await credentialRows();
    expect(activeCredential.map((c) => [c.status, typeof c.lastUsedAt])).toEqual([["active", "string"]]);

    await expectOk(await adminOp({
      operation: "alter_user", username: U.sub, active: false,
    }), "deactivate Harper user");

    const marker = `mcpstatus U inactive ${sfx}`;
    const res = await fetch(`${harper.httpURL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "tools/call", params: { name: "memory_store", arguments: { content: marker, visibility: "private" } } }),
    });
    const text = await res.text();
    expect(res.status, `an inactive Harper user's token got ${res.status}: ${text.slice(0, 300)}`).toBe(401);
    expect(JSON.parse(text)).toMatchObject({ error: "invalid_token", error_description: "token subject is not an active user" });

    expect(await memoriesWithContent(marker), "no tool call was served").toEqual([]);
    expect((await credentialRows())[0].lastUsedAt, "the inactive user's refusal did not run a tool").toBe(activeCredential[0].lastUsedAt);
  }, 60_000);

  test("a credential that maps to a principal that does not exist is refused", async () => {
    const ghost = { id: `mcpstatus-ghost-${sfx}`, sub: `idp-sub-ghost-${sfx}` };
    const now = new Date().toISOString();
    await expectOk(await adminOp({
      operation: "insert", database: "flair", table: "Credential",
      records: [{ id: `cred-${ghost.id}`, principalId: ghost.id, kind: "idp", label: "status test", status: "active", idpProvider: "status-test-idp", idpSubject: ghost.sub, createdAt: now, lastUsedAt: now }],
    }), "seed dangling credential");
    const res = await callTool(await mintToken(ghost.sub), "memory_search", { query: "anything" });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32001);
    expect(res.error?.message).toContain(`principal '${ghost.id}', which does not exist`);
  }, 30_000);

  // flair#2503 — through the real /mcp OAuth wrapper, a verified token whose
  // subject matches only a revoked Credential is refused by name (the
  // credential, its stored status and the remedy); no tool runs and the row is
  // left as it was.
  test("a token whose subject matches only a revoked credential is refused by name", async () => {
    const r = { id: `mcpstatus-r-${sfx}`, sub: `idp-sub-r-${sfx}` };
    const credentialId = `cred-${r.id}`;
    const now = new Date().toISOString();
    await expectOk(await adminOp({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: r.id, name: r.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: `mcp-oauth:${r.sub}`, createdAt: now, updatedAt: now }],
    }), "seed principal");
    await expectOk(await adminOp({
      operation: "insert", database: "flair", table: "Credential",
      records: [{ id: credentialId, principalId: r.id, kind: "idp", label: "status test", status: "revoked", idpProvider: "status-test-idp", idpSubject: r.sub, createdAt: now, lastUsedAt: now }],
    }), "seed revoked credential");
    const credentialRows = () => adminRows({
      operation: "search_by_value", database: "flair", table: "Credential",
      search_attribute: "idpSubject", search_value: r.sub, get_attributes: ["*"],
    });
    const before = await credentialRows();
    expect(before.map((c) => [c.id, c.status]), "fixture control: the subject's only row is revoked").toEqual([[credentialId, "revoked"]]);

    const marker = `mcpstatus R revoked ${sfx}`;
    const res = await callTool(await mintToken(r.sub), "memory_store", { content: marker, visibility: "private" });
    expect(res.result, JSON.stringify(res.result)?.slice(0, 200)).toBeUndefined();
    expect(res.error?.code, JSON.stringify(res.error)).toBe(-32001);
    expect(res.error?.message).toContain(credentialId);
    expect(res.error?.message).toContain(`status "revoked"`);
    expect(res.error?.message).toMatch(/re-link/);
    expect(await memoriesWithContent(marker), "memory_store must not have written").toEqual([]);
    expect(await credentialRows(), "the revoked row is unchanged").toEqual(before);
  }, 30_000);
});
