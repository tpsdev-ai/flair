// A shared, entity-tagged skill version carries a unique marker. A reader can
// read it through attention before the current version changes. After the
// current version is replaced with one the reader cannot read, the direct
// Memory paths omit it (get and search) and attention must omit it too, over
// REST and through the native /mcp attention tool.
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
const ENTITY = `repo:fixture/attention-read-rule-${sfx}`;
const MARKER = `attention-read-rule-marker-${sfx}`;
const SEED_ID = `skill-version-${sfx}`;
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

async function attentionMarker(who: TestAgent): Promise<string | null> {
  const res = await call(who, "POST", "/AttentionQuery", { entity: ENTITY, days: 7 });
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  const body = JSON.parse(res.text);
  const hit = (body.groups?.memory ?? []).find((m: any) => typeof m.content === "string" && m.content.includes(MARKER));
  console.log(`ATTENTION REST ${who.id}: ${hit ? `MARKER PRESENT (id=${hit.id}, visibility=${hit.visibility})` : "marker absent"}`);
  return hit ? hit.content : null;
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

async function attentionMarkerMcp(): Promise<string | null> {
  const body = await mcpCall(bToken, "attention", { entity: ENTITY, days: 7 });
  const hit = (body?.groups?.memory ?? []).find((m: any) => typeof m.content === "string" && m.content.includes(MARKER));
  console.log(`ATTENTION /mcp attention: ${hit ? `MARKER PRESENT (id=${hit.id}, visibility=${hit.visibility})` : "marker absent"}`);
  return hit ? hit.content : null;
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

// Observed once, in order, so the three tests below assert the same scenario
// however the file is selected.
let beforeRest: string | null = null;
let beforeMcp: string | null = null;
let retainedRow: any = null;
let getBStatus = 0;
let searchBIds: string[] = [];
let probeRest: string | null = null;
let probeMcp: string | null = null;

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
    records: [A, B].map((a) => ({ id: a.id, name: a.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: a.publicKey, createdAt: now(), updatedAt: now() })),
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

  // A creates the shared, entity-tagged skill version carrying the marker.
  const created = await call(A, "PUT", memPath(SEED_ID), skillBody(A, SEED_ID, MARKER, { visibility: "shared" }));
  expect(created.status, created.text.slice(0, 300)).toBeLessThan(300);

  // Before the current version changes, B's attention query returns the marker
  // over REST and through the native /mcp attention tool.
  beforeRest = await attentionMarker(B);
  beforeMcp = await attentionMarkerMcp();

  // A writes a NEW current version the reader cannot read; the predecessor
  // remains retained (validTo set).
  const upd = await call(A, "PUT", memPath(SEED_ID), skillBody(A, SEED_ID, `${MARKER}-v2`, { visibility: "private" }));
  expect(upd.status, upd.text.slice(0, 300)).toBeLessThan(300);
  const successorId = JSON.parse(upd.text).id;
  expect(successorId).not.toBe(SEED_ID);
  retainedRow = await memoryRow(SEED_ID);

  // The direct Memory paths omit the retained version for B.
  const getB = await call(B, "GET", memPath(SEED_ID));
  getBStatus = getB.status;
  const searchB = await call(B, "GET", searchById(SEED_ID));
  expect(searchB.status, searchB.text.slice(0, 300)).toBe(200);
  searchBIds = (JSON.parse(searchB.text) as any[]).map((r) => r.id);

  // After the current version changes, B's attention query on the same entity,
  // over REST and through the native /mcp attention tool.
  probeRest = await attentionMarker(B);
  probeMcp = await attentionMarkerMcp();
  console.log(`PROBE REST attention(B): ${probeRest ? "MARKER PRESENT" : "marker absent"}`);
  console.log(`PROBE /mcp attention(B): ${probeMcp ? "MARKER PRESENT" : "marker absent"}`);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("attention skill-version read rule", () => {
  test("attention returns a shared skill version the reader can read", () => {
    expect(beforeRest, "attention REST returns the shared marker").not.toBeNull();
    expect(beforeMcp, "attention /mcp returns the shared marker").not.toBeNull();
  }, 30_000);

  test("memory get and search do not return a retained skill version the reader cannot read", () => {
    expect(typeof retainedRow?.validTo, "the predecessor is retained").toBe("string");
    expect(retainedRow?.visibility, "the retained version is still shared").toBe("shared");
    expect(retainedRow?.content).toContain(MARKER);
    expect(getBStatus, "the by-id read of the retained version is denied").toBe(404);
    expect(searchBIds, "the collection read omits the retained version").not.toContain(SEED_ID);
  }, 30_000);

  test("attention does not return a retained skill version the reader cannot read", () => {
    expect(probeRest, "REST attention omits the retained version").toBeNull();
    expect(probeMcp, "the /mcp attention tool omits the retained version").toBeNull();
  }, 30_000);
});
