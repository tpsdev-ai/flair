// mcp-audience-binding-igmt.test.ts — ops-igmt: EXECUTED must-fail proof that
// flair's /mcp audience binding rejects tokens minted for a different resource
// or a different issuer, and accepts the correctly-bound token.
//
// This is the "a read is not a firing" closure: flint verified by READ that
// @harperfast/oauth 2.5.0 withMCPAuth verifies {audience: <issuer>/mcp, issuer}
// and 401s with resource_metadata. This test FIRES it against a live ephemeral
// Harper (never prod) by seeding a signing key we control and hand-signing three
// tokens:
//
//   (1) aud = <other resource>, iss = pinned  -> 401 invalid_token
//   (2) aud = <issuer>/mcp,   iss = pinned  -> accepted (handler runs)
//   (3) aud = <issuer>/mcp,   iss = <other> -> 401 invalid_token
//
// The signing key is seeded directly into oauth.harper_oauth_mcp_keys (the same
// table withMCPAuth's getAllPublicKeys reads) so we hold the private half and can
// mint arbitrary tokens without going through the plugin's own mint path.
//
// Tokens are signed with `jose` (a direct flair dependency) rather than
// `jsonwebtoken` (only transitive via @harperfast/oauth), so the lock does not
// depend on a hoisted transitive package.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

const ISSUER = "https://mcp-aud-test.flair.internal";
const RESOURCE = `${ISSUER}/mcp`;
const OTHER_RESOURCE = "https://other.example/mcp";
const OTHER_ISSUER = "https://evil.example";
const KID = "igmt-test-key";

let harper: HarperInstance;
let privateKeyPem: string;
let publicKeyPem: string;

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

async function signToken(opts: { audience: string; issuer: string; subject?: string; scope?: string }): Promise<string> {
  const key = await importPKCS8(privateKeyPem, "RS256");
  return new SignJWT({ client_id: "igmt-client", ...(opts.scope ? { scope: opts.scope } : {}) })
    .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
    .setIssuer(opts.issuer)
    .setAudience(opts.audience)
    .setSubject(opts.subject ?? "igmt-agent")
    .setExpirationTime("5m")
    .sign(key);
}

async function postMcp(token: string): Promise<{ status: number; wwwAuth: string | null; body: string }> {
  return postMcpBody(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
}

async function postMcpBody(token: string, payload: unknown): Promise<{ status: number; wwwAuth: string | null; body: string }> {
  const res = await fetch(`${harper.httpURL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  return {
    status: res.status,
    wwwAuth: res.headers.get("www-authenticate"),
    body: await res.text(),
  };
}

async function adminSearch(table: string, attribute: string, value: string): Promise<any[]> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader() },
    body: JSON.stringify({
      operation: "search_by_value",
      database: "flair",
      table,
      search_attribute: attribute,
      search_value: value,
      get_attributes: ["*"],
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`admin search ${table}.${attribute} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`admin search ${table}.${attribute} answered a body that is not JSON: ${text.slice(0, 300)}`);
  }
  if (!Array.isArray(body)) throw new Error(`admin search ${table}.${attribute} answered a non-list: ${text.slice(0, 300)}`);
  return body;
}

async function allAgents(): Promise<any[]> {
  return adminSearch("Agent", "id", "*");
}

describe("MCP audience binding (ops-igmt) — executed must-fail", () => {
  beforeAll(async () => {
    // Generate an RSA keypair we control, so we can hand-sign tokens.
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    publicKeyPem = publicKey;
    privateKeyPem = privateKey;

    harper = await startHarper({
      cwd: process.cwd(),
      serverEnv: {
        FLAIR_MCP_OAUTH: "true",
        FLAIR_MCP_ISSUER: ISSUER,
        FLAIR_MCP_JIT_PROVISION: "1",
        OAUTH_GITHUB_CLIENT_ID: "audience-binding-client",
        OAUTH_GITHUB_CLIENT_SECRET: "audience-binding-secret",
        OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
      },
    });

    // Seed the signing key into the table withMCPAuth verifies against.
    const seed = await adminOp({
      operation: "insert",
      database: "oauth",
      table: "harper_oauth_mcp_keys",
      records: [
        {
          kid: KID,
          alg: "RS256",
          public_key_pem: publicKeyPem,
          private_key_pem: privateKeyPem,
          created_at: Math.floor(Date.now() / 1000),
        },
      ],
    });
    expect(seed.status).toBe(200);
  }, 180_000);

  afterAll(async () => {
    await stopHarper(harper);
  }, HARPER_STOP_BUDGET_MS);

  test("(1) wrong audience -> 401 invalid_token + resource_metadata", async () => {
    const token = await signToken({ audience: OTHER_RESOURCE, issuer: ISSUER });
    const r = await postMcp(token);
    expect(r.status).toBe(401);
    expect(r.wwwAuth).toMatch(/^Bearer\s+resource_metadata="/);
    expect(r.body).toContain("invalid_token");
  });

  test("(2) correct audience + issuer -> accepted (handler runs)", async () => {
    const token = await signToken({ audience: RESOURCE, issuer: ISSUER });
    const r = await postMcp(token);
    // Not 401: withMCPAuth passed the request to the handler, which returns a
    // JSON-RPC response (200) for a valid initialize.
    expect(r.status).toBe(200);
    expect(r.wwwAuth).toBeNull();
    expect(r.body).toContain("jsonrpc");
  });

  test("(3) correct audience but wrong issuer -> 401 invalid_token", async () => {
    const token = await signToken({ audience: RESOURCE, issuer: OTHER_ISSUER });
    const r = await postMcp(token);
    expect(r.status).toBe(401);
    expect(r.wwwAuth).toMatch(/^Bearer\s+resource_metadata="/);
    expect(r.body).toContain("invalid_token");
  });

  test("(4) a quarantined subject -> 401 invalid_token and no Agent or Credential row", async () => {
    const sub = "unverified:igmt-claim#0123456789abcdef";
    const token = await signToken({ audience: RESOURCE, issuer: ISSUER, subject: sub, scope: "memory:read" });
    const before = await allAgents();
    const r = await postMcpBody(token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "hello" } },
    });
    const creds = await adminSearch("Credential", "idpSubject", sub);
    const after = await allAgents();
    expect(
      r.status,
      `status with ${creds.length} Credential row(s) and ${after.length - before.length} new Agent row(s)`,
    ).toBe(401);
    expect(r.wwwAuth).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
    expect(r.body).toContain("invalid_token");
    expect(creds, "no Credential row for the quarantined subject").toEqual([]);
    expect(after, "no Agent row was created").toEqual(before);

    // The transport's own predicate requires the random suffix; a subject in
    // the reserved namespace without one reaches the handler's refusal. Its
    // challenge names the protected-resource document exactly.
    const handlerSub = "unverified:igmt-handler";
    const handlerToken = await signToken({ audience: RESOURCE, issuer: ISSUER, subject: handlerSub, scope: "memory:read" });
    const own = await postMcpBody(handlerToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "hello" } },
    });
    expect(own.status).toBe(401);
    expect(own.wwwAuth).toBe(`Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="memory:read memory:write principal:read"`);
    expect(own.body).toContain("invalid_token");
    expect(await adminSearch("Credential", "idpSubject", handlerSub)).toEqual([]);

    // The named discovery document, served by this instance, names this
    // instance's /mcp resource.
    const prm = await fetch(`${harper.httpURL}/.well-known/oauth-protected-resource/mcp`);
    expect(prm.status).toBe(200);
    const document: any = await prm.json();
    expect(document.resource).toBe(`${ISSUER}/mcp`);
  });

  test("(5) an ordinary subject -> accepted and provisioned (control)", async () => {
    const sub = `igmt-ordinary-${Date.now().toString(36)}`;
    const token = await signToken({ audience: RESOURCE, issuer: ISSUER, subject: sub, scope: "memory:read" });
    const before = await allAgents();
    const r = await postMcpBody(token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "hello" } },
    });
    expect(r.status).toBe(200);
    const creds = await adminSearch("Credential", "idpSubject", sub);
    expect(creds).toHaveLength(1);
    expect(creds[0].kind).toBe("idp");
    expect(creds[0].status).toBe("active");
    const after = await allAgents();
    expect(after).toHaveLength(before.length + 1);
    expect(after.map((a) => a.id)).toContain(creds[0].principalId);
  });
});
