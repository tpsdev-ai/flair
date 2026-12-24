// credential-idp-mapping-writes.test.ts — REAL Harper.
//
// An IdP identity mapping is a `Credential` row of kind "idp": the /mcp
// resolver (resources/mcp-handler.ts) and the XAA jwt-bearer grant
// (resources/XAA.ts) resolve a subject to the principal that row names. An
// administrator and trusted server code write such rows: the /mcp and XAA JIT
// provisioners in-process, and `flair mcp enable` / `flair principal link`
// through the operations API. Through the Credential resource, on POST, PUT and
// PATCH, a verified non-admin agent cannot:
//
//   - create a kind:"idp" row;
//   - change a row's kind to or from "idp";
//   - change idpSubject, idpProvider or principalId on an idp row it owns;
//   - change an idp row's status to anything but "revoked", so it cannot
//     reactivate one.
//
// It writes and deletes only credentials it owns, and may relabel, revoke and
// delete its own idp row.
//
// What the refusal cases assert:
//   - the status: 403 naming `idp_mapping_admin_only` for the IdP rule's
//     refusals; 403 for the owner refusals, with the owner refusal's message
//     in the principalId case (the owner-field guard, which runs before the
//     IdP rule) and the not-owned PUT cases; any 4xx for the
//     other-route and malformed-body cases; the DELETE-by-query case asserts
//     no status, only that the row is unchanged;
//   - that a named refusal does not echo a subject the request carried;
//   - for a refused write to a stored row, that the whole stored row is the
//     same right after the refusal as before it; for a refused create, that no
//     row was stored;
//   - /mcp resolution: a token for a subject the refused write would newly map
//     does not resolve, and a linked row the write targeted still resolves to
//     its owner (or, when revoked, to nobody);
//   - XAA resolution, in the POST and idpProvider cases only.
//
// Still allowed: a non-admin agent creating its own webauthn, bearer-token and
// ed25519 credentials; relabelling or revoking its own idp row; an admin agent
// creating and editing idp rows over REST; the operations-API linker; and the
// in-process XAA JIT provisioner.
//
// Mutation check: remove the post(), put() or patch() guard in
// resources/Credential.ts, or its stored-owner check — the cases for that
// path go red.
//
// Agents resolve to the least-privilege `flair-agent` Harper user (provisioned
// in beforeAll), the production posture, whose role grants Credential full CRUD
// — so a 403 here, named or an owner refusal, is flair's own rule, not Harper's
// table permissions. The other-route and malformed-body cases accept any 4xx.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { SignJWT, exportJWK, generateKeyPair, importPKCS8 } from "jose";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { provisionIdpIdentityMapping } from "../../src/lib/mcp-enable";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";

const FORBIDDEN_PORTS = new Set([9925, 9926]);
const MCP_ISSUER = "https://idp-mapping-writes.flair.internal";
const MCP_RESOURCE = `${MCP_ISSUER}/mcp`;
const MCP_KID = "idp-mapping-writes-key";
const XAA_ISSUER = "https://idp.idp-mapping-writes.invalid";
const XAA_IDP_ID = "idp-mapping-writes-xaa";
const REFUSAL = "idp_mapping_admin_only";
const sfx = Date.now().toString(36);

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

// W: the non-admin writer. V: another non-admin principal. ADM: an admin agent.
const W = mkAgent(`idpw-writer-${sfx}`);
const V = mkAgent(`idpw-other-${sfx}`);
const ADM = mkAgent(`idpw-admin-${sfx}`);
// The server cannot read F as the principal a write names, nor confirm C.
const F = mkAgent(`idpw-target-fault-${sfx}`);
const C = mkAgent(`idpw-confirm-fault-${sfx}`);

const WRITE_POINT = "credential-row-write";
let pauseDir: string;
let harper: HarperInstance;
let mcpPrivateKeyPem: string;
let xaaSigningKey: any;
let xaaKid: string;
let jwksServer: Server;

function assertOwnInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || FORBIDDEN_PORTS.has(port)) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} / ${h.opsURL} is not an instance this test started`);
  }
}

async function ops(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation} on ${op.table}: ${text.slice(0, 300)}`).toBe(200);
  return text.length > 0 ? JSON.parse(text) : undefined;
}

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

async function signed(agent: TestAgent, method: string, path: string, body?: unknown): Promise<{ status: number; text: string; retryAfter: string | null }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method,
    headers: {
      Authorization: ed25519Header(agent, method, path),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

async function readCredential(id: string): Promise<any> {
  const rows = await ops({
    operation: "search_by_value", database: "flair", table: "Credential",
    search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  return Array.isArray(rows) ? (rows[0] ?? null) : null;
}

async function credentialsForSubject(sub: string): Promise<any[]> {
  const rows = await ops({
    operation: "search_by_value", database: "flair", table: "Credential",
    search_attribute: "idpSubject", search_type: "equals", search_value: sub, get_attributes: ["*"],
  });
  return Array.isArray(rows) ? rows : [];
}

/** The whole stored row, to compare before and after a refused write. */
async function snapshot(id: string): Promise<Record<string, unknown>> {
  const row = await readCredential(id);
  expect(row, `no stored row ${id}`).not.toBeNull();
  return row;
}

/** The stored row is exactly as it was before the refused write. */
async function expectUnchanged(id: string, before: Record<string, unknown>): Promise<void> {
  expect(await readCredential(id), `row ${id} changed`).toEqual(before);
}

/** Seed a credential row through the operations API (an operator's write). */
async function seedCredential(row: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  await ops({ operation: "insert", database: "flair", table: "Credential", records: [{ status: "active", createdAt: now, ...row }] });
}

/** Link `sub` to `principal` with the function `flair mcp enable` / `flair principal link` use. */
async function link(principal: string, sub: string, idpProvider = "idpw-test"): Promise<string> {
  const opsPort = Number(new URL(harper.opsURL).port);
  await provisionIdpIdentityMapping({
    opsPortOrUrl: opsPort,
    adminUser: harper.admin.username,
    adminPass: harper.admin.password,
    principal,
    principalKind: "agent",
    idpProvider,
    idpSubject: sub,
  });
  const rows = (await credentialsForSubject(sub)).filter((r) => r.kind === "idp" && r.status === "active");
  expect(rows.length, `exactly one active mapping for ${sub} after linking`).toBe(1);
  return String(rows[0].id);
}

function expectRefused(res: { status: number; text: string }, what: string, sub?: string): void {
  expect(res.status, `${what} returned ${res.status}: ${res.text.slice(0, 300)}`).toBe(403);
  expect(res.text, `${what}: the refusal names the rule`).toContain(REFUSAL);
  if (sub) expect(res.text.includes(sub), `${what}: the refusal must not echo the subject`).toBe(false);
}

// A non-admin collection write to an owner-scoped table is refused before the
// Credential resource runs: it must address one record by its id.
const ADDRESSED_WRITE_REFUSAL = "a non-admin write to Credential must address one record by its id";
function expectAddressedWriteRefusal(res: { status: number; text: string }, what: string, sub?: string): void {
  expect(res.status, `${what} returned ${res.status}: ${res.text.slice(0, 300)}`).toBe(403);
  expect(res.text, `${what}: the refusal names the rule`).toContain(ADDRESSED_WRITE_REFUSAL);
  if (sub) expect(res.text.includes(sub), `${what}: the refusal must not echo the subject`).toBe(false);
}

function expect4xx(res: { status: number; text: string }, what: string): void {
  expect(res.status >= 400 && res.status < 500, `${what} returned ${res.status}: ${res.text.slice(0, 300)}`).toBe(true);
}

// ── /mcp: which principal does a token for `sub` resolve to? ─────────────────

async function mintMcpToken(sub: string): Promise<string> {
  const key = await importPKCS8(mcpPrivateKeyPem, "RS256");
  // The scope memory_store requires (flair#3076).
  return new SignJWT({ client_id: "idp-mapping-writes-client", scope: "memory:write" })
    .setProtectedHeader({ alg: "RS256", kid: MCP_KID, typ: "at+jwt" })
    .setIssuer(MCP_ISSUER)
    .setAudience(MCP_RESOURCE)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);
}

/** The agentId a memory_store through /mcp lands under, or null when the call is refused. */
async function mcpActsAs(sub: string): Promise<string | null> {
  const marker = `idpw-mcp-${sub}-${randomUUID()}`;
  const res = await fetch(`${harper.httpURL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await mintMcpToken(sub)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_store", arguments: { content: marker, visibility: "private" } } }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, `/mcp returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  const body = JSON.parse(text);
  const rows = await ops({
    operation: "search_by_value", database: "flair", table: "Memory",
    search_attribute: "content", search_value: marker, get_attributes: ["id", "agentId"],
  });
  if (body.error) {
    expect(Array.isArray(rows) ? rows.length : 0, "a refused tools/call stores nothing").toBe(0);
    return null;
  }
  expect(Array.isArray(rows) && rows.length === 1, `memory_store stored one row: ${text.slice(0, 300)}`).toBe(true);
  return String(rows[0].agentId);
}

// ── XAA: which principal does a jwt-bearer grant for `sub` issue tokens to? ──

async function xaaGrantPrincipal(sub: string): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: "memory:read" })
    .setProtectedHeader({ alg: "ES256", kid: xaaKid })
    .setIssuer(XAA_ISSUER)
    .setSubject(sub)
    .setAudience(harper.httpURL)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(xaaSigningKey);
  const res = await fetch(`${harper.httpURL}/OAuthToken`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status !== 200) return null;
  const accessToken = JSON.parse(text).access_token;
  const rows = await ops({
    operation: "search_by_value", database: "flair", table: "OAuthToken",
    search_attribute: "tokenHash", search_type: "equals",
    search_value: createHash("sha256").update(accessToken).digest("hex"), get_attributes: ["principalId"],
  });
  return Array.isArray(rows) && rows[0] ? String(rows[0].principalId) : null;
}

beforeAll(async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  mcpPrivateKeyPem = privateKey;

  pauseDir = mkdtempSync(join(tmpdir(), "flair-idpw-pause-"));
  harper = await startHarper({
    serverEnv: {
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: pauseDir,
      FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL: `credential-target:${F.id},credential-target-confirm:${C.id}`,
      FLAIR_MCP_OAUTH: "true",
      FLAIR_MCP_ISSUER: MCP_ISSUER,
      FLAIR_MCP_JIT_PROVISION: "",
      OAUTH_GITHUB_CLIENT_ID: "idp-mapping-writes-client",
      OAUTH_GITHUB_CLIENT_SECRET: "idp-mapping-writes-secret",
      OAUTH_GITHUB_REDIRECT_URI: `${MCP_ISSUER}/oauth`,
    },
  });
  assertOwnInstance(harper);

  await ops({
    operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
    records: [{ kid: MCP_KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }],
  });

  await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
  await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);

  const now = new Date().toISOString();
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [
      { id: W.id, name: W.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: W.publicKey, createdAt: now, updatedAt: now },
      { id: V.id, name: V.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: V.publicKey, createdAt: now, updatedAt: now },
      ...[F, C].map(({ id, publicKey }) => ({ id, name: id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey, createdAt: now, updatedAt: now })),
      { id: ADM.id, name: ADM.id, kind: "agent", type: "agent", role: "admin", admin: true, status: "active", publicKey: ADM.publicKey, createdAt: now, updatedAt: now },
    ],
  });

  // A test XAA IdP: a loopback JWKS server and an IdpConfig with JIT on (the default).
  const kp = await generateKeyPair("ES256");
  xaaSigningKey = kp.privateKey;
  xaaKid = `k-${randomUUID()}`;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: xaaKid, alg: "ES256", use: "sig" };
  const jwksBody = JSON.stringify({ keys: [jwk] });
  jwksServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(jwksBody);
  });
  await new Promise<void>((resolve, reject) => {
    jwksServer.once("error", reject);
    jwksServer.listen(0, "127.0.0.1", () => resolve());
  });
  jwksServer.unref();
  const addr = jwksServer.address();
  if (addr === null || typeof addr === "string" || addr.address !== "127.0.0.1" || FORBIDDEN_PORTS.has(addr.port)) {
    throw new Error(`JWKS server bound ${JSON.stringify(addr)}, not an ephemeral loopback port`);
  }
  await ops({
    operation: "insert", database: "flair", table: "IdpConfig",
    records: [{
      id: XAA_IDP_ID, name: "idp-mapping-writes", issuer: XAA_ISSUER,
      jwksUri: `http://127.0.0.1:${addr.port}/jwks`, clientId: "idp-mapping-writes-xaa-client",
      jitProvision: true, defaultTrustTier: "unverified", enabled: true, createdAt: now,
    }],
  });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (jwksServer) jwksServer.close();
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, 60_000);

describe("only an administrator or the server creates an IdP mapping", () => {
  test("a non-admin POST that creates an idp mapping is refused (idp_mapping_admin_only)", async () => {
    const sub = `idpw-post-${sfx}`;
    const res = await signed(W, "POST", "/Credential", { kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub, label: "x" });
    expectRefused(res, "POST kind:idp", sub);
    expect(await credentialsForSubject(sub)).toEqual([]);
    expect(await mcpActsAs(sub)).toBeNull();

    const xaaSub = `idpw-post-xaa-${sfx}`;
    const xres = await signed(W, "POST", "/Credential", { kind: "idp", idpProvider: XAA_IDP_ID, idpSubject: xaaSub });
    expectRefused(xres, "POST kind:idp (XAA provider)", xaaSub);
    expect(await credentialsForSubject(xaaSub)).toEqual([]);
    // No mapping: the grant JIT-provisions a fresh principal (the in-process writer), never the writer.
    const principal = await xaaGrantPrincipal(xaaSub);
    expect(principal).not.toBeNull();
    expect(principal).not.toBe(W.id);
    const jit = (await credentialsForSubject(xaaSub)).filter((r) => r.kind === "idp");
    expect(jit.length, "the XAA JIT provisioner wrote its own mapping").toBe(1);
    expect(jit[0].principalId).toBe(principal);
  }, 90_000);

  test("a non-admin PUT that creates an idp mapping is refused (idp_mapping_admin_only)", async () => {
    const sub = `idpw-putnew-${sfx}`;
    const id = `idpw-putnew-${randomUUID()}`;
    expectRefused(await signed(W, "PUT", `/Credential/${id}`, { id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub }), "PUT new kind:idp", sub);
    expect(await readCredential(id)).toBeNull();
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);

  test("a non-admin multi-record PUT that creates an idp mapping is refused by the addressed-write rule", async () => {
    const sub = `idpw-bulk-${sfx}`;
    const id = `idpw-bulk-${randomUUID()}`;
    const res = await signed(W, "PUT", "/Credential/", [{ id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub }]);
    expectAddressedWriteRefusal(res, "multi-record PUT kind:idp", sub);
    expect(await readCredential(id)).toBeNull();
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);
  test("a non-admin PUT or POST of an idp mapping on another route stores nothing", async () => {
    const sub = `idpw-collput-${sfx}`;
    const id = `idpw-collput-${randomUUID()}`;
    const put = await signed(W, "PUT", "/Credential/", { id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub });
    expect4xx(put, "collection PUT (object)");
    const post = await signed(W, "POST", `/Credential/${id}`, { id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub });
    expect4xx(post, "record-path POST");
    expect(await credentialsForSubject(sub)).toEqual([]);
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);
});

describe("a non-admin write that changes a credential's kind to idp is refused", () => {
  test("a non-admin PUT that changes kind to idp is refused (idp_mapping_admin_only)", async () => {
    const id = `idpw-own-bearer-put-${randomUUID()}`;
    await seedCredential({ id, principalId: W.id, kind: "bearer-token", label: "mine" });
    const sub = `idpw-kindput-${sfx}`;
    const before = await snapshot(id);
    expectRefused(await signed(W, "PUT", `/Credential/${id}`, { id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub }), "PUT kind→idp", sub);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);

  test("a non-admin PATCH that changes kind to idp is refused (idp_mapping_admin_only)", async () => {
    const id = `idpw-own-bearer-patch-${randomUUID()}`;
    await seedCredential({ id, principalId: W.id, kind: "bearer-token", label: "mine" });
    const sub = `idpw-kindpatch-${sfx}`;
    const before = await snapshot(id);
    expectRefused(await signed(W, "PATCH", `/Credential/${id}`, { kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub }), "PATCH kind→idp", sub);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);
  test("a non-admin PATCH that changes only the kind to idp is refused (idp_mapping_admin_only)", async () => {
    const sub = `idpw-kindonly-${sfx}`;
    const created = await signed(W, "POST", "/Credential", { kind: "bearer-token", idpProvider: "mcp-oauth", idpSubject: sub });
    expect([200, 201], `POST bearer-token returned ${created.status}: ${created.text.slice(0, 300)}`).toContain(created.status);
    const [row] = await credentialsForSubject(sub);
    expect(row?.kind).toBe("bearer-token");
    expect(await mcpActsAs(sub)).toBeNull();
    const before = await snapshot(row.id);
    expectRefused(await signed(W, "PATCH", `/Credential/${row.id}`, { kind: "idp" }), "PATCH kind-only →idp", sub);
    await expectUnchanged(row.id, before);
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);

  test("a non-admin PATCH with a malformed body naming idp stores no mapping", async () => {
    const id = `idpw-own-bearer-arr-${randomUUID()}`;
    await seedCredential({ id, principalId: W.id, kind: "bearer-token", label: "mine" });
    const sub = `idpw-kindarr-${sfx}`;
    const before = await snapshot(id);
    const arr = await signed(W, "PATCH", `/Credential/${id}`, { kind: ["idp"], idpProvider: "mcp-oauth", idpSubject: sub });
    expect4xx(arr, "PATCH kind:[idp]");
    await expectUnchanged(id, before);
    const coll = await signed(W, "PATCH", "/Credential/", [{ id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub }]);
    expect4xx(coll, "collection PATCH (array)");
    await expectUnchanged(id, before);
    expect(await mcpActsAs(sub)).toBeNull();
  }, 60_000);
});

describe("a non-admin write that changes an idp mapping is refused", () => {
  test("a non-admin PATCH that changes idpSubject is refused (idp_mapping_admin_only)", async () => {
    const linked = `idpw-linked-subj-${sfx}`;
    const id = await link(W.id, linked);
    const moved = `idpw-moved-subj-${sfx}`;
    const before = await snapshot(id);
    expectRefused(await signed(W, "PATCH", `/Credential/${id}`, { idpSubject: moved }), "PATCH idpSubject", moved);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(moved)).toBeNull();
    expect(await mcpActsAs(linked)).toBe(W.id); // the operator's mapping keeps working
  }, 60_000);

  test("a non-admin PUT that changes idpSubject is refused (idp_mapping_admin_only)", async () => {
    const linked = `idpw-linked-putsubj-${sfx}`;
    const id = await link(W.id, linked);
    const before = await readCredential(id);
    const moved = `idpw-moved-putsubj-${sfx}`;
    expectRefused(await signed(W, "PUT", `/Credential/${id}`, { ...before, idpSubject: moved }), "PUT idpSubject", moved);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(moved)).toBeNull();
    expect(await mcpActsAs(linked)).toBe(W.id);
  }, 60_000);

  test("a non-admin PATCH that changes idpProvider is refused (idp_mapping_admin_only)", async () => {
    const linked = `idpw-linked-prov-${sfx}`;
    const id = await link(W.id, linked);
    const before = await snapshot(id);
    expectRefused(await signed(W, "PATCH", `/Credential/${id}`, { idpProvider: XAA_IDP_ID }), "PATCH idpProvider");
    await expectUnchanged(id, before);
    // /mcp first: the XAA grant below JIT-provisions its own mapping for this subject.
    expect(await mcpActsAs(linked)).toBe(W.id);
    expect(await xaaGrantPrincipal(linked)).not.toBe(W.id);
  }, 60_000);

  test("a non-admin write that removes a null idpProvider, or sets an absent one to null, is refused (idp_mapping_admin_only)", async () => {
    // A null and an absent value are different stored values to the rule.
    const nullRow = `idpw-null-provider-${randomUUID()}`;
    const nullSub = `idpw-null-provider-${sfx}`;
    await seedCredential({ id: nullRow, principalId: W.id, kind: "idp", idpProvider: null, idpSubject: nullSub });
    const nullBefore = await snapshot(nullRow);
    expect(nullBefore.idpProvider).toBeNull();
    const { idpProvider: _dropped, ...withoutProvider } = nullBefore;
    expectRefused(await signed(W, "PUT", `/Credential/${nullRow}`, withoutProvider), "PUT without the null idpProvider", nullSub);
    await expectUnchanged(nullRow, nullBefore);

    const absentRow = `idpw-absent-provider-${randomUUID()}`;
    const absentSub = `idpw-absent-provider-${sfx}`;
    await seedCredential({ id: absentRow, principalId: W.id, kind: "idp", idpSubject: absentSub });
    const absentBefore = await snapshot(absentRow);
    expect("idpProvider" in absentBefore && absentBefore.idpProvider !== undefined).toBe(false);
    expectRefused(await signed(W, "PATCH", `/Credential/${absentRow}`, { idpProvider: null }), "PATCH idpProvider absent→null", absentSub);
    await expectUnchanged(absentRow, absentBefore);
  }, 60_000);

  test("a non-admin PATCH that changes kind away from idp is refused (idp_mapping_admin_only)", async () => {
    const linked = `idpw-linked-kind-${sfx}`;
    const id = await link(W.id, linked);
    const before = await snapshot(id);
    expectRefused(await signed(W, "PATCH", `/Credential/${id}`, { kind: "bearer-token" }), "PATCH kind idp→bearer-token");
    await expectUnchanged(id, before);
    expect(await mcpActsAs(linked)).toBe(W.id);
  }, 60_000);

  test("a non-admin PATCH that sets a revoked idp row active is refused (idp_mapping_admin_only)", async () => {
    const linked = `idpw-linked-revoked-${sfx}`;
    const id = await link(W.id, linked);
    await ops({ operation: "update", database: "flair", table: "Credential", records: [{ id, status: "revoked", updatedAt: new Date().toISOString() }] });
    expect(await mcpActsAs(linked)).toBeNull();
    const before = await snapshot(id);
    expectRefused(await signed(W, "PATCH", `/Credential/${id}`, { status: "active" }), "PATCH status revoked→active", linked);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(linked)).toBeNull();
  }, 60_000);

  test("a non-admin PATCH that changes principalId is refused by the owner-field guard", async () => {
    const linked = `idpw-linked-owner-${sfx}`;
    const id = await link(W.id, linked);
    const before = await snapshot(id);
    const res = await signed(W, "PATCH", `/Credential/${id}`, { principalId: V.id });
    expect(res.status, `PATCH principalId returned ${res.status}: ${res.text.slice(0, 300)}`).toBe(403);
    // The owner-field guard runs before the IdP rule, so this is its refusal, not idp_mapping_admin_only.
    expect(res.text).toContain("the owner of a record cannot be changed");
    await expectUnchanged(id, before);
    expect(await mcpActsAs(linked)).toBe(W.id);
  }, 60_000);
});

describe("a non-admin agent writes and deletes only credentials it owns", () => {
  test("a non-admin collection PUT to an idp credential it does not own is refused by the addressed-write rule", async () => {
    const linked = `idpw-other-bulk-${sfx}`;
    const id = await link(V.id, linked);
    const before = await readCredential(id);
    // The element names no principalId.
    const res = await signed(W, "PUT", "/Credential/", [{ id, kind: "idp", idpProvider: before.idpProvider, idpSubject: linked, status: "active" }]);
    expectAddressedWriteRefusal(res, "collection PUT to another principal's idp credential", linked);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(linked)).toBe(V.id);
  }, 60_000);

  test("a non-admin collection PUT to a bearer-token credential it does not own is refused by the addressed-write rule", async () => {
    const id = `idpw-other-bearer-${randomUUID()}`;
    await seedCredential({ id, principalId: V.id, kind: "bearer-token", label: "theirs" });
    const before = await snapshot(id);
    const res = await signed(W, "PUT", "/Credential/", [{ id, kind: "bearer-token", label: "mine now" }]);
    expectAddressedWriteRefusal(res, "collection PUT to another principal's bearer-token credential");
    await expectUnchanged(id, before);
  }, 60_000);

  test("a non-admin DELETE of an idp credential it does not own is refused", async () => {
    const linked = `idpw-other-del-${sfx}`;
    const id = await link(V.id, linked);
    const before = await snapshot(id);
    const res = await signed(W, "DELETE", `/Credential/${id}`);
    expect(res.status, `DELETE returned ${res.status}: ${res.text.slice(0, 300)}`).toBe(403);
    await expectUnchanged(id, before);
    expect(await mcpActsAs(linked)).toBe(V.id);
  }, 60_000);
  test("a non-admin DELETE by query leaves idp credentials it does not own in place", async () => {
    const linked = `idpw-other-qdel-${sfx}`;
    const id = await link(V.id, linked);
    const before = await snapshot(id);
    const res = await signed(W, "DELETE", `/Credential/?idpSubject=${linked}`);
    expect(await readCredential(id), `row after a collection DELETE (${res.status}: ${res.text.slice(0, 200)})`).toEqual(before);
    expect(await mcpActsAs(linked)).toBe(V.id);
  }, 60_000);
});

describe("legitimate writers are unchanged", () => {
  test("a non-admin agent still creates its own webauthn, bearer-token and ed25519 credentials", async () => {
    for (const kind of ["webauthn", "bearer-token", "ed25519"]) {
      const res = await signed(W, "POST", "/Credential", { kind, label: `own ${kind}` });
      expect([200, 201, 204], `POST ${kind} returned ${res.status}: ${res.text.slice(0, 300)}`).toContain(res.status);
      const id = `idpw-own-${kind}-${randomUUID()}`;
      const put = await signed(W, "PUT", `/Credential/${id}`, { id, kind, label: `own ${kind}` });
      expect([200, 201, 204], `PUT ${kind} returned ${put.status}: ${put.text.slice(0, 300)}`).toContain(put.status);
      expect((await readCredential(id)).principalId).toBe(W.id);
    }
  }, 60_000);

  test("a non-admin agent relabels and then revokes its own idp row", async () => {
    const linked = `idpw-linked-self-${sfx}`;
    const id = await link(W.id, linked);
    const relabel = await signed(W, "PATCH", `/Credential/${id}`, { label: "my laptop" });
    expect([200, 204], `PATCH label returned ${relabel.status}: ${relabel.text.slice(0, 300)}`).toContain(relabel.status);
    expect((await readCredential(id)).label).toBe("my laptop");
    const revoke = await signed(W, "PATCH", `/Credential/${id}`, { status: "revoked" });
    expect([200, 204], `PATCH status revoked returned ${revoke.status}: ${revoke.text.slice(0, 300)}`).toContain(revoke.status);
    expect((await readCredential(id)).status).toBe("revoked");
    expect(await mcpActsAs(linked)).toBeNull();
  }, 60_000);

  test("an admin agent creates an idp row for another principal over REST and edits its subject", async () => {
    const sub = `idpw-admin-${sfx}`;
    const id = `idpw-admin-${randomUUID()}`;
    const put = await signed(ADM, "PUT", `/Credential/${id}`, { id, principalId: W.id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub });
    expect([200, 201, 204], `admin PUT returned ${put.status}: ${put.text.slice(0, 300)}`).toContain(put.status);
    expect(await mcpActsAs(sub)).toBe(W.id);
    const sub2 = `idpw-admin2-${sfx}`;
    const patch = await signed(ADM, "PATCH", `/Credential/${id}`, { idpSubject: sub2 });
    expect([200, 204], `admin PATCH returned ${patch.status}: ${patch.text.slice(0, 300)}`).toContain(patch.status);
    expect(await mcpActsAs(sub2)).toBe(W.id);
    const sub3 = `idpw-admin3-${sfx}`;
    const post = await signed(ADM, "POST", "/Credential", { principalId: V.id, kind: "idp", idpProvider: "mcp-oauth", idpSubject: sub3 });
    expect([200, 201, 204], `admin POST returned ${post.status}: ${post.text.slice(0, 300)}`).toContain(post.status);
    expect(await mcpActsAs(sub3)).toBe(V.id);
  }, 60_000);

  test("the operations-API linker maps a subject, and the XAA JIT provisioner maps an unknown one", async () => {
    const linked = `idpw-linker-${sfx}`;
    await link(V.id, linked);
    expect(await mcpActsAs(linked)).toBe(V.id);
    const xaaSub = `idpw-jit-${sfx}`;
    const first = await xaaGrantPrincipal(xaaSub);
    expect(first).not.toBeNull();
    expect(await xaaGrantPrincipal(xaaSub)).toBe(first); // the JIT row resolves on the next grant
  }, 60_000);
});

async function withPausedCredentialWrite(write: () => ReturnType<typeof signed>, change: () => Promise<void>, point = WRITE_POINT) {
  for (const marker of ["arm", "claimed", "paused", "go", "released"]) {
    rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  }
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const pending = write();
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(pauseDir, `paused.${point}`)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(existsSync(join(pauseDir, `paused.${point}`)), "owner write reached the pause").toBe(true);
    await change();
  } finally {
    writeFileSync(join(pauseDir, `go.${point}`), "");
    await pending;
  }
  const response = await pending;
  expect(readFileSync(join(pauseDir, `released.${point}`), "utf8")).toBe("go");
  return response;
}

describe("owner Credential writes confirm mapping fields", () => {
  for (const method of ["PATCH", "PUT"] as const) {
    for (const field of ["status", "kind", "idpProvider", "idpSubject", "principalId"] as const) {
      test(`${method} returns stored_row_changed for a ${field} difference at confirmation`, async () => {
        const id = `idpw-confirm-${randomUUID()}`;
        const sub = `${id}-subject`;
        const initial = {
          id, principalId: W.id, kind: "idp", status: "active", idpProvider: "mcp-oauth",
          idpSubject: sub, label: "mapping", createdAt: new Date().toISOString(),
        };
        await seedCredential(initial);
        expect(await mcpActsAs(sub)).toBe(W.id);
        const values = {
          status: "revoked", kind: "bearer-token", idpProvider: "updated-provider",
          idpSubject: `${sub}-updated`, principalId: V.id,
        };
        let committed: Record<string, unknown> | undefined;
        const result = await withPausedCredentialWrite(
          () => signed(W, method, `/Credential/${id}`, method === "PUT" ? { ...initial, label: "owner label" } : { label: "owner label" }),
          async () => {
            await ops({ operation: "update", database: "flair", table: "Credential", records: [{ ...initial, [field]: values[field] }] });
            committed = await snapshot(id);
            expect(committed[field]).toBe(values[field]);
          },
        );
        expect(result.status, result.text).toBe(409);
        expect(JSON.parse(result.text).error).toBe("stored_row_changed");
        expect(await readCredential(id)).toEqual(committed);
        if (field === "status" || field === "kind" || field === "idpSubject") {
          expect(await mcpActsAs(sub)).toBeNull();
        } else {
          expect(await mcpActsAs(sub)).toBe(field === "principalId" ? V.id : W.id);
        }
      }, 60_000);
    }

    test(`${method} relabels the owner's mapping when the committed fields match`, async () => {
      const id = `idpw-confirm-control-${randomUUID()}`;
      const initial = {
        id, principalId: W.id, kind: "idp", status: "active", idpProvider: "mcp-oauth",
        idpSubject: `${id}-subject`, label: "mapping", createdAt: new Date().toISOString(),
      };
      await seedCredential(initial);
      const result = await withPausedCredentialWrite(
        () => signed(W, method, `/Credential/${id}`, method === "PUT" ? { ...initial, label: "owner label" } : { label: "owner label" }),
        async () => {},
      );
      expect([200, 204], result.text).toContain(result.status);
      expect((await readCredential(id)).label).toBe("owner label");
      expect(await mcpActsAs(initial.idpSubject)).toBe(W.id);
    }, 60_000);
  }
});


describe("Credential transaction boundaries", () => {
  // An owner's array (collection) PUT never reaches the Credential resource: the
  // owner-scoped write rule refuses a non-admin collection write first, so the
  // resource's batch-wide confirmation (covered directly by
  // test/unit-isolated/credential-committed-row.test.ts) is not reachable over HTTP
  // for a non-admin owner.
  test("an owner array PUT is refused by the addressed-write rule and writes nothing", async () => {
    const rows = [0, 1].map((index) => ({
      id: `idpw-batch-${index}-${randomUUID()}`, principalId: W.id, kind: "idp", status: "active",
      idpProvider: "mcp-oauth", idpSubject: `idpw-batch-${randomUUID()}`, label: "mapping",
      createdAt: new Date().toISOString(),
    }));
    for (const row of rows) await seedCredential(row);
    const before = await Promise.all(rows.map((row) => snapshot(row.id)));
    const result = await signed(W, "PUT", "/Credential/", rows.map((row) => ({ ...row, label: "owner label" })));
    expectAddressedWriteRefusal(result, "owner array PUT", rows[1].idpSubject);
    for (const [i, row] of rows.entries()) await expectUnchanged(row.id, before[i]);
    expect(await mcpActsAs(rows[0].idpSubject)).toBe(W.id);
  }, 60_000);

  for (const method of ["PUT", "PATCH"] as const) {
    test(`${method} completes when an administrator changes the row after confirmation`, async () => {
      const initial = {
        id: `idpw-confirmed-${randomUUID()}`, principalId: W.id, kind: "idp", status: "active",
        idpProvider: "mcp-oauth", idpSubject: `idpw-confirmed-${randomUUID()}`, label: "mapping",
        createdAt: new Date().toISOString(),
      };
      await seedCredential(initial);
      const result = await withPausedCredentialWrite(
        () => signed(W, method, `/Credential/${initial.id}`, method === "PUT" ? { ...initial, label: "owner label" } : { label: "owner label" }),
        async () => {
          await ops({ operation: "update", database: "flair", table: "Credential", records: [{ id: initial.id, principalId: initial.principalId, kind: initial.kind, createdAt: initial.createdAt, status: "revoked" }] });
          expect((await readCredential(initial.id)).status).toBe("revoked");
        },
        "credential-row-write-confirmed",
      );
      expect([200, 204], result.text).toContain(result.status);
      const stored = await readCredential(initial.id);
      expect(stored.label).toBe("owner label");
      expect(stored.status).toBe("revoked");
      expect(await mcpActsAs(initial.idpSubject)).toBeNull();
    }, 60_000);
  }
});

describe("a Credential write checks the stored kind of the principal it maps", () => {
  type Kind = string | null | undefined;
  type Reply = Awaited<ReturnType<typeof signed>>;
  const newId = () => `idpw-kind-${randomUUID()}`;

  /** Store a principal through the operations API; an undefined kind stores no kind field. */
  async function storePrincipal(id: string, kind: Kind): Promise<string> {
    await ops({
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id, name: id, status: "active", publicKey: "pending", createdAt: new Date().toISOString(), ...(kind === undefined ? {} : { kind }) }],
    });
    return id;
  }
  function expectAnswer(res: Reply, status: number, code: string): void {
    expect(res.status, res.text).toBe(status);
    expect(JSON.parse(res.text).error).toBe(code);
    expect(res.retryAfter).toBe(status === 503 ? "5" : null);
  }
  const write = (agent: TestAgent, method: string, id: string, body: object) =>
    signed(agent, method, method === "POST" ? "/Credential" : `/Credential/${id}`, method === "PATCH" ? body : { id, ...body });

  for (const c of [
    { name: "C-post", method: "POST", refused: "surface", code: "surface_principal_dormant", supported: "human",
      seed: null, body: (p: string) => ({ principalId: p, kind: "idp", idpProvider: "mcp-oauth", idpSubject: p }) },
    { name: "C-put", method: "PUT", refused: "surface", code: "surface_principal_dormant", supported: "agent",
      seed: () => ({ principalId: W.id, kind: "ed25519", status: "revoked" }), body: (p: string) => ({ principalId: p, kind: "ed25519" }) },
    { name: "C-reactivate", method: "PATCH", refused: null, code: "principal_policy_invalid", supported: undefined,
      seed: (p: string) => ({ principalId: p, kind: "bearer-token", status: "revoked" }), body: () => ({ status: "active" }) },
    { name: "C-move", method: "PATCH", refused: "surface", code: "surface_principal_dormant", supported: "human",
      seed: () => ({ principalId: W.id, kind: "bearer-token" }), body: (p: string) => ({ principalId: p }) },
  ]) {
    test(`${c.name}: an admin ${c.method} refuses kind ${c.refused} and stores kind ${c.supported}`, async () => {
      for (const kind of [c.refused, c.supported] as Kind[]) {
        const id = newId();
        const target = await storePrincipal(newId(), kind);
        if (c.seed) await seedCredential({ id, ...c.seed(target) });
        const before = await readCredential(id);
        const res = await write(ADM, c.method, id, c.body(target));
        if (kind === c.refused) {
          expectAnswer(res, 403, c.code);
          expect(await readCredential(id)).toEqual(before);
        } else {
          expect([200, 201, 204], res.text).toContain(res.status);
          expect(await readCredential(id)).toMatchObject({ principalId: target, status: "active" });
        }
      }
    }, 60_000);
  }

  for (const method of ["POST", "PUT", "PATCH"]) {
    test(`C-owner: an owner ${method} is refused when its principal's record cannot be read`, async () => {
      for (const owner of [F, W]) {
        const id = newId();
        if (method !== "POST") await seedCredential({ id, principalId: owner.id, kind: "bearer-token", label: "before" });
        const before = await readCredential(id);
        const res = await write(owner, method, id, { kind: "bearer-token", label: "after" });
        if (owner === F) {
          expectAnswer(res, 503, "principal_policy_unavailable");
          expect(await readCredential(id)).toEqual(before);
        } else {
          expect([200, 201, 204], res.text).toContain(res.status);
          expect(await readCredential(id)).toMatchObject({ principalId: owner.id, label: "after" });
        }
      }
    }, 60_000);
  }

  test("C-missing: an owner PATCH of a credential that is not stored answers the same for every kind of the named principal", async () => {
    const targets = [
      W.id, F.id, newId(), await storePrincipal(newId(), "human"), await storePrincipal(newId(), "surface"), await storePrincipal(newId(), null),
    ];
    const answers = new Set<string>();
    for (const principalId of targets) {
      const id = newId();
      const res = await signed(W, "PATCH", `/Credential/${id}`, { principalId, kind: "bearer-token", status: "active" });
      answers.add(`${res.status} ${res.text.replaceAll(id, "<id>").replaceAll(principalId, "<principal>")}`);
      expect(await readCredential(id)).toBeNull();
    }
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toStartWith("404 ");
  }, 60_000);

  test("C-batch: a collection PUT stores no element when its second element is refused", async () => {
    for (const second of ["surface", "human"]) {
      const targets = [await storePrincipal(newId(), "human"), await storePrincipal(newId(), second)];
      const rows = targets.map((principalId) => ({ id: newId(), principalId, kind: "webauthn" }));
      const res = await signed(ADM, "PUT", "/Credential/", rows);
      if (second === "surface") expectAnswer(res, 403, "surface_principal_dormant");
      else expect([200, 201, 204], res.text).toContain(res.status);
      for (const row of rows) {
        const stored = await readCredential(row.id);
        if (second === "surface") expect(stored).toBeNull();
        else expect(stored).toMatchObject({ ...row, status: "active" });
      }
    }
  }, 60_000);

  for (const [name, method, first, change, status, code] of [
    ["C-confirm", "POST", "human", "surface", 403, "surface_principal_dormant"],
    ["C-confirm", "PUT", "human", "surface", 403, "surface_principal_dormant"],
    ["C-confirm", "PATCH", "human", "surface", 403, "surface_principal_dormant"],
    ["C-removed", "POST", "human", "no record", 409, "stored_row_changed"],
    ["C-appears", "POST", "no record", "surface", 403, "surface_principal_dormant"],
  ] as const) {
    test(`${name}: ${method} refuses a principal that goes from ${first} to ${change} after staging, and stores the row when it stays`, async () => {
      for (const changes of [true, false]) {
        const id = newId();
        const target = newId();
        if (first !== "no record") await storePrincipal(target, first);
        if (method !== "POST") await seedCredential({ id, principalId: W.id, kind: "bearer-token" });
        const before = await readCredential(id);
        const res = await withPausedCredentialWrite(
          () => write(ADM, method, id, { principalId: target, kind: "bearer-token" }),
          async () => {
            if (!changes) return;
            if (change === "no record") await ops({ operation: "delete", database: "flair", table: "Agent", ids: [target] });
            else await storePrincipal(target, change);
          },
          "credential-target-staged",
        ) as Reply;
        if (changes) {
          expectAnswer(res, status, code);
          expect(await readCredential(id)).toEqual(before);
        } else {
          expect([200, 201, 204], res.text).toContain(res.status);
          expect(await readCredential(id)).toMatchObject({ principalId: target, status: "active" });
        }
      }
    }, 60_000);
  }

  test("C-read: a failed confirmation read refuses an admin POST and an owner PATCH, and stores nothing", async () => {
    for (const [writer, method] of [[ADM, "POST"], [C, "PATCH"]] as const) {
      const id = newId();
      if (method === "PATCH") await seedCredential({ id, principalId: C.id, kind: "bearer-token" });
      const before = await readCredential(id);
      expectAnswer(await write(writer, method, id, { principalId: C.id, kind: "bearer-token", label: "after" }), 503, "principal_policy_unavailable");
      expect(await readCredential(id)).toEqual(before);
    }
  }, 60_000);

  test("C-cleanup: an owner still revokes, reads and deletes a credential when its principal's record cannot be read", async () => {
    const id = newId();
    await seedCredential({ id, principalId: F.id, kind: "bearer-token" });
    expectAnswer(await write(F, "PATCH", id, { label: "after" }), 503, "principal_policy_unavailable");
    expect([200, 204]).toContain((await write(F, "PATCH", id, { status: "revoked" })).status);
    expect((await readCredential(id)).status).toBe("revoked");
    expect((await signed(F, "GET", `/Credential/${id}`)).status).toBe(200);
    expect([200, 204]).toContain((await signed(F, "DELETE", `/Credential/${id}`)).status);
    expect(await readCredential(id)).toBeNull();
  }, 60_000);
});
