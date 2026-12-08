/**
 * One disposable Harper seeded for the current-policy REST checks: agents A and
 * B, an admin-role agent M, a deactivated agent D, the operator (the
 * instance's Basic credential) and an anonymous caller. A and B each own a
 * private and a shared Memory row, a credential, a Soul row, a WorkspaceState
 * row and a pointer row, and A owns a Soul version row, every one carrying its
 * own marker, so a response that carries a row it should not shows that row's
 * marker.
 *
 * Rows other than the embedded ones are seeded through the operations API,
 * and stored state is read back through it: a whole row, or the absence of
 * one, is compared before and after each refused write. Seeded Memory rows
 * carry no embedding, which the server's embedding migration would otherwise
 * fill in on a delayed cycle while the checks run; the fixture embeds them
 * itself first, through the same operator PATCH that migration sends, so
 * seeded Memory rows only change when a request changes them.
 *
 * With opts.mqttWebSocket the instance also serves MQTT over WebSocket on its
 * HTTP port (StartHarperOptions.mqttWebSocket); the TCP and TLS MQTT listeners
 * stay off.
 *
 * With opts.mcpOAuth the instance also serves the native /mcp endpoint with
 * OAuth on and just-in-time provisioning off. The fixture stores an RS256
 * signing key in the OAuth key table, maps one token subject to agent A with an
 * active IdP credential, and mints access tokens with that key (`mcp`).
 */
import nacl from "tweetnacl";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { startHarper, stopHarper, type HarperInstance } from "./harper-lifecycle";
import { assertProductionAuth, withProductionAuth } from "./production-auth";
import { assertOwnInstance, basicAuthOf } from "./own-harper-instance";

export interface Principal {
  id: string;
  publicKey: string;
  secretKey: Uint8Array;
}

export type Caller = "anonymous" | "operator" | Principal;

export interface Answer {
  status: number;
  /** The whole wire body. */
  text: string;
}

export type SeededRow =
  | "aPrivate" | "aShared" | "bPrivate" | "bShared"
  | "aCredential" | "bCredential" | "aSoul" | "bSoul"
  | "aWorkspace" | "bWorkspace" | "aPointer" | "bPointer" | "aVersion";

export interface EmbeddedRows {
  /** The text the embedded aPrivate and bShared rows start with, used as the query and task text. */
  topic: string;
  ids: Record<"aPrivate" | "bShared" | "bPrivate", string>;
  markers: Record<"aPrivate" | "bShared" | "bPrivate", string>;
}

/** OAuth access to the native /mcp endpoint (opts.mcpOAuth only). */
export interface McpAccess {
  /** The token subject an active IdP credential maps to agent A. */
  aSubject: string;
  /** The id of that credential row. */
  aCredentialId: string;
  /** An access token for `sub` granting `scope` (space-separated), signed with the instance's signing key. */
  token(sub: string, scope: string): Promise<string>;
}

/** The issuer the fixture's /mcp endpoint is configured with. */
const MCP_ISSUER = "https://policy.flair.internal";
const MCP_KID = "policy-fixture-key";
/** The environment that turns the /mcp endpoint on, with just-in-time provisioning off. */
const MCP_OAUTH_ENV: Record<string, string> = {
  FLAIR_MCP_OAUTH: "true",
  FLAIR_MCP_ISSUER: MCP_ISSUER,
  FLAIR_MCP_JIT_PROVISION: "",
  FLAIR_MCP_RATE_LIMIT: "1000",
  OAUTH_GITHUB_CLIENT_ID: "policy-client",
  OAUTH_GITHUB_CLIENT_SECRET: "policy-client-value",
  OAUTH_GITHUB_REDIRECT_URI: `${MCP_ISSUER}/oauth`,
};

export interface PolicyFixture {
  harper: HarperInstance;
  sfx: string;
  a: Principal;
  b: Principal;
  /** An admin-role agent, authenticating with its own key. */
  m: Principal;
  /** A deactivated agent. */
  d: Principal;
  ids: Record<SeededRow, string>;
  markers: Record<SeededRow, string>;
  /** The contentHash and tag the four seeded private and shared Memory rows carry, for collection queries. */
  memoryTag: string;
  /** Insert rows through the operations API. */
  seed(table: string, records: Record<string, unknown>[]): Promise<void>;
  /** Every stored row of a table, as canonical JSON. */
  table(name: string): Promise<string>;
  /** Rows written through the signed Memory PUT path, so they carry real embeddings (opts.embedded only). */
  embedded?: EmbeddedRows;
  request(caller: Caller, method: string, path: string, body?: unknown): Promise<Answer>;
  /** The Authorization header `request` sends for this caller, method and path; undefined for anonymous. */
  authorization(caller: Caller, method: string, path: string): string | undefined;
  /** The stored row as canonical JSON, or "absent". */
  row(table: string, id: string): Promise<string>;
  /** Stored rows whose indexed attribute equals value, as canonical JSON. */
  rowsWhere(table: string, attribute: string, value: string): Promise<string>;
  /** A fresh marker for a write's payload. */
  marker(label: string): string;
  /** Whether this instance serves MQTT over WebSocket on its HTTP port (opts.mqttWebSocket). */
  mqttWebSocket: boolean;
  /** OAuth access to /mcp (opts.mcpOAuth only). */
  mcp?: McpAccess;
}

function makePrincipal(id: string): Principal {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function signature(p: Principal, method: string, pathWithSearch: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${p.id}:${ts}:${nonce}:${method}:${pathWithSearch}`), p.secretKey);
  return `TPS-Ed25519 ${p.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** JSON with every object's keys sorted, so two reads of the same row compare equal as text. */
export function canonical(value: unknown): string {
  const sort = (v: any): any =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}

export async function startPolicyFixture(
  opts: { root?: string; harperBinDir?: string; embedded?: boolean; mqttWebSocket?: boolean; mcpOAuth?: boolean } = {},
): Promise<PolicyFixture> {
  const harper = await startHarper({
    cwd: opts.root,
    harperBinDir: opts.harperBinDir,
    serverEnv: withProductionAuth({
      ...(opts.mcpOAuth ? { ...MCP_OAUTH_ENV } : {}),
      FLAIR_RETRIEVAL_MODE: "hybrid",
    }),
    mqttWebSocket: opts.mqttWebSocket === true,
  });
  try {
    assertOwnInstance(harper);
    await assertProductionAuth(harper);
    const sfx = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const a = makePrincipal(`policy-a-${sfx}`);
    const b = makePrincipal(`policy-b-${sfx}`);
    const m = makePrincipal(`policy-m-${sfx}`);
    const d = makePrincipal(`policy-d-${sfx}`);
    const marker = (label: string) => `mk-${label}-${sfx}-${randomUUID().slice(0, 8)}`;
    const markers = {
      aPrivate: marker("a-private"),
      aShared: marker("a-shared"),
      bPrivate: marker("b-private"),
      bShared: marker("b-shared"),
      aCredential: marker("a-credential"),
      bCredential: marker("b-credential"),
      aSoul: marker("a-soul"),
      bSoul: marker("b-soul"),
      aWorkspace: marker("a-workspace"),
      bWorkspace: marker("b-workspace"),
      aPointer: marker("a-pointer"),
      bPointer: marker("b-pointer"),
      aVersion: marker("a-version"),
    };
    const ids = {
      aPrivate: `mem-a-private-${sfx}`,
      aShared: `mem-a-shared-${sfx}`,
      bPrivate: `mem-b-private-${sfx}`,
      bShared: `mem-b-shared-${sfx}`,
      aCredential: `cred-a-${sfx}`,
      bCredential: `cred-b-${sfx}`,
      aSoul: `${a.id}:policy-voice`,
      bSoul: `${b.id}:policy-voice`,
      aWorkspace: `ws-a-${sfx}`,
      bWorkspace: `ws-b-${sfx}`,
      /** The pointer rows' Memory ids: rows A and B own, outside the tagged collection. */
      aPointer: `mem-a-pointed-${sfx}`,
      bPointer: `mem-b-pointed-${sfx}`,
      aVersion: `version-a-${sfx}`,
    };
    const memoryTag = `policy-tag-${sfx}`;

    const op = async (body: Record<string, unknown>): Promise<any> => {
      assertOwnInstance(harper);
      const res = await fetch(harper.opsURL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.status !== 200) throw new Error(`fixture ${String(body.operation)} on ${String(body.table)} answered ${res.status}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };
    const insert = (table: string, records: unknown[]) => op({ operation: "insert", database: "flair", table, records });
    const now = new Date().toISOString();

    await insert(
      "Agent",
      [
        [a, "agent", "active"],
        [b, "agent", "active"],
        [m, "admin", "active"],
        [d, "agent", "deactivated"],
      ].map(([p, role, status]) => {
        const x = p as Principal;
        return {
          id: x.id, name: x.id, displayName: `display ${x.id}`, kind: "agent", type: "agent", role, admin: role === "admin",
          status, publicKey: x.publicKey, defaultTrustTier: role === "admin" ? "endorsed" : "unverified", createdAt: now, updatedAt: now,
        };
      }),
    );
    await insert("Memory", [
      { id: ids.aPrivate, agentId: a.id, content: markers.aPrivate, contentHash: memoryTag, tags: [memoryTag], visibility: "private", durability: "standard", createdAt: now },
      { id: ids.aShared, agentId: a.id, content: markers.aShared, contentHash: memoryTag, tags: [memoryTag], visibility: "shared", durability: "standard", createdAt: now },
      { id: ids.bPrivate, agentId: b.id, content: markers.bPrivate, contentHash: memoryTag, tags: [memoryTag], visibility: "private", durability: "standard", createdAt: now },
      { id: ids.bShared, agentId: b.id, content: markers.bShared, contentHash: memoryTag, tags: [memoryTag], visibility: "shared", durability: "standard", createdAt: now },
    ]);
    await insert("Memory", [
      { id: ids.aPointer, agentId: a.id, content: marker("a-pointed"), visibility: "private", durability: "standard", createdAt: now },
      { id: ids.bPointer, agentId: b.id, content: marker("b-pointed"), visibility: "private", durability: "standard", createdAt: now },
    ]);
    await insert("MemoryHostSource", [
      { memoryId: ids.aPointer, hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: markers.aPointer }), authorId: a.id, receivedAt: now },
      { memoryId: ids.bPointer, hostSource: JSON.stringify({ v: 1, host: "policy-host", kind: "file", id: markers.bPointer }), authorId: b.id, receivedAt: now },
    ]);
    await insert("WorkspaceState", [
      { id: ids.aWorkspace, agentId: a.id, ref: "policy-ref", provider: "policy", label: "policy", timestamp: now, summary: markers.aWorkspace, createdAt: now },
      { id: ids.bWorkspace, agentId: b.id, ref: "policy-ref", provider: "policy", label: "policy", timestamp: now, summary: markers.bWorkspace, createdAt: now },
    ]);
    await insert("InstructionVersion", [
      {
        id: ids.aVersion, subjectType: "soul", subjectId: `${a.id}:policy-voice`, agentId: a.id, key: "policy-voice", version: 1,
        kind: "create", rowId: ids.aSoul, valueHash: null, previousVersionHash: null, recordHash: markers.aVersion,
        actorKind: "operator", actorId: "admin", sourceClass: "operator", createdAt: now, guarded: false, expectedVersion: null,
      },
    ]);
    await insert("Credential", [
      { id: ids.aCredential, principalId: a.id, kind: "bearer-token", label: markers.aCredential, status: "active", tokenHash: `hash-${markers.aCredential}`, tokenPrefix: "flair_at", createdAt: now },
      { id: ids.bCredential, principalId: b.id, kind: "bearer-token", label: markers.bCredential, status: "active", tokenHash: `hash-${markers.bCredential}`, tokenPrefix: "flair_at", createdAt: now },
    ]);
    await insert("Soul", [
      { id: ids.aSoul, agentId: a.id, key: "policy-voice", value: markers.aSoul, durability: "permanent", createdAt: now },
      { id: ids.bSoul, agentId: b.id, key: "policy-voice", value: markers.bSoul, durability: "permanent", createdAt: now },
    ]);

    const authorization = (caller: Caller, method: string, path: string): string | undefined =>
      caller === "operator" ? basicAuthOf(harper) : caller === "anonymous" ? undefined : signature(caller, method, path);
    const request = async (caller: Caller, method: string, path: string, body?: unknown): Promise<Answer> => {
      assertOwnInstance(harper);
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const auth = authorization(caller, method, path);
      if (auth !== undefined) headers.Authorization = auth;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      return { status: res.status, text: await res.text() };
    };
    const row = async (table: string, id: string): Promise<string> => {
      const rows = await op({ operation: "search_by_id", database: "flair", table, ids: [id], get_attributes: ["*"] });
      if (!Array.isArray(rows)) throw new Error(`stored-state read of ${table} returned a non-array body`);
      return rows.length === 0 ? "absent" : canonical(rows[0]);
    };
    const rowsWhere = async (table: string, attribute: string, value: string): Promise<string> => {
      const rows = await op({ operation: "search_by_value", database: "flair", table, search_attribute: attribute, search_value: value, get_attributes: ["*"] });
      if (!Array.isArray(rows)) throw new Error(`stored-state read of ${table} returned a non-array body`);
      return canonical(rows.map((r) => canonical(r)).sort().map((r) => JSON.parse(r)));
    };
    // Embed the operations-API Memory rows now (the request the embedding
    // migration sends), so no delayed migration cycle rewrites them mid-check.
    const seededMemory = [ids.aPrivate, ids.aShared, ids.bPrivate, ids.bShared, ids.aPointer, ids.bPointer];
    const stamps = new Set<string>();
    for (const id of seededMemory) {
      const res = await request("operator", "PATCH", `/Memory/${id}`, { embedding: null, embeddingModel: null });
      if (res.status !== 204 && res.status !== 200) throw new Error(`fixture embedding of Memory ${id} answered ${res.status}: ${res.text.slice(0, 300)}`);
      const stored = await row("Memory", id);
      const parsed = stored === "absent" ? null : JSON.parse(stored);
      if (!parsed || !Array.isArray(parsed.embedding) || typeof parsed.embeddingModel !== "string" || !parsed.embeddingModel) {
        throw new Error(`fixture Memory ${id} has no embedding and model stamp after the embedding PATCH`);
      }
      stamps.add(parsed.embeddingModel);
    }
    if (stamps.size !== 1) throw new Error(`fixture Memory rows carry more than one embedding model stamp: ${[...stamps].join(", ")}`);
    const seed = async (table: string, records: Record<string, unknown>[]) => {
      await insert(table, records);
    };
    const table = async (name: string): Promise<string> => {
      if (!/^[A-Za-z]+$/.test(name)) throw new Error(`stored-state read: invalid table name ${name}`);
      const rows = await op({ operation: "sql", sql: `SELECT * FROM flair.${name}` });
      if (!Array.isArray(rows)) throw new Error(`stored-state read of ${name} returned a non-array body`);
      return canonical(rows.map((r) => canonical(r)).sort().map((r) => JSON.parse(r)));
    };
    let embedded: EmbeddedRows | undefined;
    if (opts.embedded) {
      const topic = "the lighthouse keeper logs the tide tables every evening";
      const e: EmbeddedRows = {
        topic,
        ids: { aPrivate: `emb-a-private-${sfx}`, bShared: `emb-b-shared-${sfx}`, bPrivate: `emb-b-private-${sfx}` },
        markers: { aPrivate: marker("emb-a-private"), bShared: marker("emb-b-shared"), bPrivate: marker("emb-b-private") },
      };
      const writes: [Principal, "aPrivate" | "bShared" | "bPrivate", string, string][] = [
        [a, "aPrivate", "private", topic],
        [b, "bShared", "shared", topic],
        [b, "bPrivate", "private", "the lighthouse keeper records the tide tables each night"],
      ];
      for (const [who, k, visibility, text] of writes) {
        const id = e.ids[k];
        const res = await request(who, "PUT", `/Memory/${id}`, { id, agentId: who.id, content: `${text} ${e.markers[k]}`, visibility, durability: "standard" });
        if (res.status !== 200) throw new Error(`fixture embedded PUT ${id} answered ${res.status}: ${res.text.slice(0, 300)}`);
        const stored = await row("Memory", id);
        if (stored === "absent" || !Array.isArray(JSON.parse(stored).embedding)) throw new Error(`fixture embedded row ${id} was not stored with an embedding`);
      }
      embedded = e;
    }
    let mcp: McpAccess | undefined;
    if (opts.mcpOAuth) {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await op({
        operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
        records: [{ kid: MCP_KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }],
      });
      const aSubject = `policy-sub-a-${sfx}`;
      const aCredentialId = `cred-idp-a-${sfx}`;
      await insert("Credential", [
        { id: aCredentialId, principalId: a.id, kind: "idp", label: "policy idp", status: "active", idpProvider: "policy-idp", idpSubject: aSubject, createdAt: now },
      ]);
      const key = await importPKCS8(privateKey, "RS256");
      const token = (sub: string, scope: string) =>
        new SignJWT({ client_id: "policy-client", scope })
          .setProtectedHeader({ alg: "RS256", kid: MCP_KID, typ: "at+jwt" })
          .setIssuer(MCP_ISSUER).setAudience(`${MCP_ISSUER}/mcp`).setSubject(sub).setIssuedAt().setExpirationTime("10m")
          .sign(key);
      mcp = { aSubject, aCredentialId, token };
    }
    return { harper, sfx, a, b, m, d, ids, markers, memoryTag, seed, table, embedded, request, authorization, row, rowsWhere, marker, mqttWebSocket: opts.mqttWebSocket === true, mcp };
  } catch (err) {
    await stopHarper(harper).catch(() => undefined);
    throw err;
  }
}
