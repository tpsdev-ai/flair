// A shared, entity-tagged skill subject keeps a readable retained version while
// the current version of that subject is readable. Once the current version is
// one the reader cannot read, the direct Memory paths omit the retained version
// (get and search) and attention omits it too, over REST and through the native
// /mcp attention tool. An expired current version and an admin caller are
// covered as well.
//
// Every request targets this test's own spawned Harper (assertOwnInstance).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { tmpdir } from "node:os";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";
import { provisionIdpIdentityMapping } from "../../src/lib/mcp-enable";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
const mkAgent = (id: string): TestAgent => {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
};

const sfx = Date.now().toString(36);
const A = mkAgent(`agent-a-${sfx}`);
const B = mkAgent(`agent-b-${sfx}`);
const ADMIN_AGENT = mkAgent(`agent-admin-${sfx}`);
const ENTITY = `repo:fixture/attention-read-rule-${sfx}`;
const MARKER = `attention-read-rule-marker-${sfx}`;
const SEED_ID = `skill-version-${sfx}`;
const EXPIRED_ID = `skill-version-expired-${sfx}`;
const now = () => new Date().toISOString();

// Native /mcp harness (the mcp-principal-status pattern): an ephemeral Harper
// with MCP OAuth on, a signing key this file controls seeded into
// oauth.harper_oauth_mcp_keys, and B's token subject mapped to B's principal.
const ISSUER = `https://read-rule-${sfx}.example.test`;
const RESOURCE = `${ISSUER}/mcp`;
const KID = `read-rule-key-${sfx}`;
const B_SUB = `idp-sub-reader-${sfx}`;
let privateKeyPem = "";
let bToken = "";

let harper: HarperInstance;

function ed25519(who: TestAgent, method: string, path: string): string {
  const ts = String(Date.now());
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${who.id}:${ts}:${nonce}:${method}:${path}`), who.secretKey);
  return `TPS-Ed25519 ${who.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

async function call(auth: TestAgent | "basic", method: string, path: string, body?: unknown) {
  assertOwnInstance(harper);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  headers.Authorization = auth === "basic" ? basicAuthOf(harper) : ed25519(auth, method, path);
  const res = await fetch(harper.httpURL + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function ops(operation: Record<string, unknown>): Promise<any> {
  assertOwnInstance(harper);
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
    body: JSON.stringify(operation),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

async function memoryRow(id: string): Promise<any | null> {
  const rows = await ops({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] });
  return rows[0] ?? null;
}

function idsOf(res: { status: number; text: string }): string[] {
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  return (JSON.parse(res.text) as any[]).map((r) => r.id);
}

async function attentionMemoryIds(who: TestAgent): Promise<string[]> {
  const res = await call(who, "POST", "/AttentionQuery", { entity: ENTITY, days: 7 });
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  const body = JSON.parse(res.text);
  return (body.groups?.memory ?? []).map((m: any) => m.id).filter((id: unknown) => typeof id === "string");
}

let rpcId = 0;
async function mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  assertOwnInstance(harper);
  const res = await fetch(`${harper.httpURL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  expect(res.status, `/mcp ${name} → ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  const reply = JSON.parse(text);
  expect(reply.error, JSON.stringify(reply).slice(0, 300)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply).slice(0, 300)).toBe(false);
  return reply.result?.structuredContent;
}

async function attentionMemoryIdsMcp(): Promise<string[]> {
  const body = await mcpCall(bToken, "attention", { entity: ENTITY, days: 7 });
  return (body?.groups?.memory ?? []).map((m: any) => m.id).filter((id: unknown) => typeof id === "string");
}

async function mintToken(sub: string): Promise<string> {
  const key = await importPKCS8(privateKeyPem, "RS256");
  return new SignJWT({ client_id: `read-rule-client-${sfx}`, scope: "memory:read" })
    .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);
}

const memPath = (id: string) => `/Memory/${encodeURIComponent(id)}`;
const searchById = (id: string) => `/Memory/?id=${encodeURIComponent(id)}`;

function skillBody(who: TestAgent, id: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    id, agentId: who.id, content, trigger: `when to ${content}`,
    tags: ["skill"], durability: "persistent", entities: [ENTITY], ...extra,
  };
}

async function putSkill(who: TestAgent, id: string, content: string, visibility: string): Promise<any> {
  const res = await call(who, "PUT", memPath(id), skillBody(who, id, content, { visibility }));
  expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
  return JSON.parse(res.text);
}

// Observed once, in order, so the three tests below assert the same scenario
// however the file is selected.
let v2Id = "";
let v3Id = "";
let v4Id = "";
let readableGetStatus = 0;
let readableGetId = "";
let readableSearchIds: string[] = [];
let readableRestIds: string[] = [];
let readableMcpIds: string[] = [];
let privateGetStatus = 0;
let privateSearchIds: string[] = [];
let privateRestIds: string[] = [];
let privateMcpIds: string[] = [];
let ownerRestIds: string[] = [];
let adminRestIds: string[] = [];
let expiredGetStatus = 0;
let expiredSearchIds: string[] = [];
let expiredRestIds: string[] = [];
let expiredMcpIds: string[] = [];

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  const rsa = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  privateKeyPem = rsa.privateKey;
  harper = await startHarper({
    serverEnv: {
      FLAIR_MCP_OAUTH: "true",
      FLAIR_MCP_ISSUER: ISSUER,
      OAUTH_GITHUB_CLIENT_ID: `read-rule-client-${sfx}`,
      OAUTH_GITHUB_CLIENT_SECRET: `read-rule-secret-${sfx}`,
      OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
      FLAIR_MCP_JIT_PROVISION: "",
    },
  });
  assertOwnInstance(harper);
  // Every Harper/ops target must be this test's own ephemeral instance before
  // any helper call (provisionIdpIdentityMapping reads a numeric port).
  const opsPort = Number(new URL(harper.opsURL).port);
  const httpPort = Number(new URL(harper.httpURL).port);
  expect(harper.opsURL, `ephemeral ops API ${harper.opsURL}`).toBe(`http://127.0.0.1:${opsPort}`);
  expect(harper.httpURL, `ephemeral HTTP API ${harper.httpURL}`).toBe(`http://127.0.0.1:${httpPort}`);
  expect(opsPort).toBeGreaterThan(0);
  expect([9925, 9926], `ephemeral ops port ${opsPort}`).not.toContain(opsPort);
  expect([9925, 9926], `ephemeral HTTP port ${httpPort}`).not.toContain(httpPort);
  expect(harper.installDir.startsWith(tmpdir()), "install dir is this test's temp tree").toBe(true);

  await ops({
    operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
    records: [{ kid: KID, alg: "RS256", public_key_pem: rsa.publicKey, private_key_pem: rsa.privateKey, created_at: Math.floor(Date.now() / 1000) }],
  });
  await ops({
    operation: "upsert", database: "flair", table: "Agent",
    records: [
      ...([A, B] as TestAgent[]).map((a) => ({ id: a.id, name: a.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: a.publicKey, createdAt: now(), updatedAt: now() })),
      { id: ADMIN_AGENT.id, name: ADMIN_AGENT.id, kind: "agent", type: "agent", role: "admin", admin: true, status: "active", publicKey: ADMIN_AGENT.publicKey, createdAt: now(), updatedAt: now() },
    ],
  });
  await provisionIdpIdentityMapping({
    opsPortOrUrl: opsPort,
    adminUser: harper.admin.username,
    adminPass: harper.admin.password,
    principal: B.id,
    principalKind: "agent",
    idpProvider: "read-rule-test-idp",
    idpSubject: B_SUB,
  });
  bToken = await mintToken(B_SUB);

  console.log(`SEED ${SEED_ID} entity=${ENTITY}`);

  // A creates v1 (SEED_ID, shared), then updates the same subject to v2
  // (shared) and v3 (shared). Each update keeps the entity tag.
  await putSkill(A, SEED_ID, MARKER, "shared");
  v2Id = (await putSkill(A, SEED_ID, `${MARKER}-v2`, "shared")).id;
  expect(v2Id).not.toBe(SEED_ID);
  v3Id = (await putSkill(A, v2Id, `${MARKER}-v3`, "shared")).id;
  expect(v3Id).not.toBe(v2Id);

  // While the current version (v3) is readable, the retained v2 is readable
  // through the direct Memory paths, REST attention and /mcp attention.
  const readableGet = await call(B, "GET", memPath(v2Id));
  readableGetStatus = readableGet.status;
  readableGetId = readableGetStatus === 200 ? JSON.parse(readableGet.text).id : "";
  readableSearchIds = idsOf(await call(B, "GET", searchById(v2Id)));
  readableRestIds = await attentionMemoryIds(B);
  readableMcpIds = await attentionMemoryIdsMcp();

  // A then updates the lineage to v4, a version B may not read.
  v4Id = (await putSkill(A, v3Id, `${MARKER}-v4`, "private")).id;
  expect(v4Id).not.toBe(v3Id);

  // B receives neither the root nor the retained v2 through the direct Memory
  // paths; attention must omit both too.
  privateGetStatus = (await call(B, "GET", memPath(v2Id))).status;
  privateSearchIds = idsOf(await call(B, "GET", searchById(v2Id)));
  privateRestIds = await attentionMemoryIds(B);
  privateMcpIds = await attentionMemoryIdsMcp();
  // The owner A still receives the retained v2 via attention.
  ownerRestIds = await attentionMemoryIds(A);

  // An admin caller's attention still returns the retained v2.
  adminRestIds = await attentionMemoryIds(ADMIN_AGENT);

  // B3(a): a current version that has EXPIRED, planted the way the 2139 suite
  // expires one. The retained/current row carries expiresAt in the past.
  await putSkill(A, EXPIRED_ID, `${MARKER}-expired`, "shared");
  const expiredRow = await memoryRow(EXPIRED_ID);
  expect(expiredRow, "the expired fixture row exists").not.toBeNull();
  await ops({
    operation: "upsert", database: "flair", table: "Memory",
    records: [{ ...expiredRow, expiresAt: "2020-01-01T00:00:00.000Z" }],
  });
  expiredGetStatus = (await call(B, "GET", memPath(EXPIRED_ID))).status;
  expiredSearchIds = idsOf(await call(B, "GET", searchById(EXPIRED_ID)));
  expiredRestIds = await attentionMemoryIds(B);
  expiredMcpIds = await attentionMemoryIdsMcp();
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("attention skill-version read rule", () => {
  test("a reader receives a shared retained version while the current version is readable", () => {
    expect(readableGetStatus, "the by-id read of the retained v2 is allowed").toBe(200);
    expect(readableGetId).toBe(v2Id);
    expect(readableSearchIds, "the collection read includes the retained v2").toContain(v2Id);
    expect(readableRestIds, "REST attention returns the retained v2").toContain(v2Id);
    expect(readableMcpIds, "the /mcp attention tool returns the retained v2").toContain(v2Id);
  }, 30_000);

  test("Memory get and search omit retained versions the reader may not read", () => {
    expect(privateGetStatus, "the by-id read of v2 is denied once the current version is one B may not read").toBe(404);
    expect(privateSearchIds, "the collection read omits v2 once the current version is one B may not read").not.toContain(v2Id);
    expect(expiredGetStatus, "the by-id read of an expired current version is denied").toBe(404);
    expect(expiredSearchIds, "the collection read omits an expired current version").not.toContain(EXPIRED_ID);
  }, 30_000);

  test("attention omits a retained version the reader may not read, and keeps it for the owner and an admin", () => {
    expect(privateRestIds, "REST attention omits the retained root").not.toContain(SEED_ID);
    expect(privateRestIds, "REST attention omits the retained v2").not.toContain(v2Id);
    expect(privateMcpIds, "the /mcp attention tool omits the retained root").not.toContain(SEED_ID);
    expect(privateMcpIds, "the /mcp attention tool omits the retained v2").not.toContain(v2Id);
    expect(ownerRestIds, "the owner still receives the retained v2").toContain(v2Id);
    expect(adminRestIds, "an admin caller still receives the retained v2").toContain(v2Id);
    expect(expiredRestIds, "REST attention omits an expired current version").not.toContain(EXPIRED_ID);
    expect(expiredMcpIds, "the /mcp attention tool omits an expired current version").not.toContain(EXPIRED_ID);
  }, 30_000);
});
