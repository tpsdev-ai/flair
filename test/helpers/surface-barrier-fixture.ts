/**
 * The real-Harper fixture of the surface-principal barrier tests
 * (test/integration/surface-barrier.test.ts): one Harper with production
 * authentication, MQTT over WebSocket and native /mcp OAuth on, the
 * least-privilege agent account provisioned through the product's own
 * ensureFlairAgentRole/ensureFlairAgentUser, and parties that each hold every
 * credential kind: an Ed25519 key, a Basic password, a Harper operation token,
 * a Harper session and an IdP subject mapped to the principal.
 *
 * Failed policy reads are injected through the product's test-only hook
 * (resources/principal-policy.ts TEST_PRINCIPAL_POLICY_READ_FAIL_ENV, and the
 * native MCP Credential-read hook), which is armed for named fault parties
 * only; every other party reads normally.
 *
 * The principal-policy refusal lines are read back from the server's output,
 * so a test names the layer that refused.
 */
import nacl from "tweetnacl";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { SignJWT, importPKCS8 } from "jose";
import { startHarper, stopHarper, type HarperInstance } from "./harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "./own-harper-instance";
import { assertProductionAuth, withProductionAuth } from "./production-auth";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";

export const ISSUER = "https://barrier.flair.internal";
const KID = "barrier-fixture-key";
export const ALL_SCOPES = "memory:read memory:write principal:read principal:admin";
export const DORMANT_MESSAGE = "surface principals are dormant; use a human or agent principal.";
export const DORMANT_BODY = JSON.stringify({ error: "surface_principal_dormant", message: DORMANT_MESSAGE });
const REFUSAL_LINE = /\[flair\] principal policy refused: layer=([a-z0-9-]+) principal=("(?:[^"\\]|\\.)*")[^\n]*/g;

export interface Party {
  id: string;
  kind: string;
  publicKey: string;
  secretKey: Uint8Array;
  password: string;
  operationToken: string;
  sessionId: string;
  subject: string;
}

export interface Answer { status: number; headers: Record<string, string>; text: string }

/**
 * How an upgrade's observation ended: the server's first close frame; the
 * window elapsed with the socket still open and no close frame; the socket
 * ended or errored before either; or the server answered without upgrading.
 */
export type UpgradeEnd = "close-frame" | "open-through-window" | "socket-ended" | "socket-error" | "not-upgraded";

export interface UpgradeAnswer {
  status: number;
  /** The first close frame, or null when none arrived (`ended` says why). */
  close: { code: number | null; reason: string } | null;
  ended: UpgradeEnd;
  /** The payloads of the data messages the server sent before the observation ended, in order, as UTF-8. */
  messages: string[];
}

export interface UpgradeOptions {
  protocol?: string;
  /** How long the socket must stay open with no close frame (default 3 s); it starts once `during` settles. */
  windowMs?: number;
  /** Runs once the upgrade is answered, before the window starts (e.g. a write the subscription delivers). */
  during?: () => Promise<unknown>;
}

/** A fault party: an agent principal whose policy read fails at `layer`. */
export interface FaultSpec { name: string; layer: string }

export interface BarrierFixture {
  harper: HarperInstance;
  sfx: string;
  surface: Party;
  legacy: Party;
  faults: Record<string, Party>;
  /** The IdP subject whose Credential scan fails (native MCP pre-dispatch). */
  faultSubject: string;
  ops(body: Record<string, unknown>): Promise<any>;
  /** A new party; `id` names it exactly (default: a unique id from `label`). */
  addParty(label: string, kind: string, role?: string, id?: string): Promise<Party>;
  setKind(id: string, kind: string): Promise<void>;
  headers(p: Party, credential: "ed25519" | "basic" | "harper-token" | "session", method: string, path: string): Record<string, string>;
  send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Answer>;
  upgrade(path: string, headers: Record<string, string>, options?: UpgradeOptions): Promise<UpgradeAnswer>;
  mcpToken(subject: string, scope?: string): Promise<string>;
  /** The policy refusal layers logged for `principal`, in order. */
  layers(principal: string): string[];
  /** The whole policy refusal lines logged for `principal`, in order. */
  lines(principal: string): string[];
  /** Wait for the refusal lines of `principal` past `before` to settle, then answer their layers. */
  settledLayers(principal: string, before: number, firstMs?: number): Promise<string[]>;
}

function signature(p: Pick<Party, "id" | "secretKey">, method: string, pathWithSearch: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${p.id}:${ts}:${nonce}:${method}:${pathWithSearch}`), p.secretKey);
  return `TPS-Ed25519 ${p.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

/** Harper's session cookie name for a request whose Host is `host` and that carries no Origin header. */
export function sessionCookieName(host: string): string {
  return `${host.replace(/^https?:\/\//, "").replace(/\W/, "_")}-hdb-session`;
}

/**
 * Read an upgraded socket until the server's first close frame, the socket's
 * end or error, or the window elapsing with the socket open, and record the data
 * messages on the way. Harper accepts the upgrade before its HTTP chain decides,
 * so a refusal arrives as the first close frame. A rejected `during` rejects
 * the observation (a failed setup step is not an answer).
 */
export function observeUpgradedSocket(
  socket: Duplex,
  head: Buffer | undefined,
  status: number,
  options: Pick<UpgradeOptions, "windowMs" | "during"> = {},
): Promise<UpgradeAnswer> {
  const windowMs = options.windowMs ?? 3_000;
  return new Promise((resolve, reject) => {
    const messages: string[] = [];
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ended: UpgradeEnd, close: UpgradeAnswer["close"] = null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve({ status, close, ended, messages: messages.slice() });
    };
    let buf = Buffer.from(head ?? Buffer.alloc(0));
    let fragments: Buffer[] | null = null;
    const scan = () => {
      // Server frames are unmasked (RFC 6455 5.1).
      while (!done && buf.length >= 2) {
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        if (buf.length < at + len) return;
        const payload = buf.subarray(at, at + len);
        buf = buf.subarray(at + len);
        if (opcode === 0x8) return finish("close-frame", { code: payload.length >= 2 ? payload.readUInt16BE(0) : null, reason: payload.subarray(2).toString("utf8") });
        // A text or binary message, or a continuation of one; control frames (ping, pong) carry no message.
        if (opcode === 0x1 || opcode === 0x2) fragments = [payload];
        else if (opcode === 0x0 && fragments) fragments.push(payload);
        else continue;
        if (fin) { messages.push(Buffer.concat(fragments).toString("utf8")); fragments = null; }
      }
    };
    socket.on("data", (c: Buffer) => { buf = Buffer.concat([buf, c]); scan(); });
    socket.on("end", () => finish("socket-ended"));
    socket.on("close", () => finish("socket-ended"));
    socket.on("error", () => finish("socket-error"));
    scan();
    Promise.resolve()
      .then(() => options.during?.())
      .then(
        () => { if (!done) timer = setTimeout(() => finish("open-through-window"), windowMs); },
        (err: unknown) => {
          if (done) return;
          done = true;
          socket.destroy();
          reject(err);
        },
      );
  });
}

export async function startBarrierFixture(faults: readonly FaultSpec[]): Promise<BarrierFixture> {
  const sfx = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const faultIds = Object.fromEntries(faults.map((f) => [f.name, `barrier-fault-${f.name}-${sfx}`]));
  const faultSubject = `barrier-sub-fault-${sfx}`;
  const harper = await startHarper({
    serverEnv: withProductionAuth({
      FLAIR_MCP_OAUTH: "true",
      FLAIR_MCP_ISSUER: ISSUER,
      FLAIR_MCP_JIT_PROVISION: "",
      FLAIR_MCP_RATE_LIMIT: "100000",
      OAUTH_GITHUB_CLIENT_ID: "barrier-client",
      OAUTH_GITHUB_CLIENT_SECRET: "barrier-client-value",
      OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
      FLAIR_RATE_LIMIT: "off",
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL: faults.map((f) => `${f.layer}:${faultIds[f.name]}`).join(","),
      FLAIR_TEST_MCP_CREDENTIAL_READ_FAIL_SUB: faultSubject,
    }),
    mqttWebSocket: true,
  });
  try {
    assertOwnInstance(harper);
    await assertProductionAuth(harper);
    if (typeof harper.getLog !== "function") throw new Error("barrier fixture: the Harper instance exposes no captured log");
    const ops = async (body: Record<string, unknown>): Promise<any> => {
      assertOwnInstance(harper);
      const res = await fetch(harper.opsURL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      if (res.status !== 200) throw new Error(`barrier fixture ${String(body.operation)} answered ${res.status}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };
    assertOwnInstance(harper);
    await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
    assertOwnInstance(harper);
    await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);
    const role = `barrier_reader_${sfx}`;
    await ops({ operation: "add_role", role, permission: { super_user: false, flair: { tables: { Memory: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] } } } } });
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await ops({ operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys", records: [{ kid: KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }] });
    const signingKey = await importPKCS8(privateKey, "RS256");
    const now = new Date().toISOString();

    const makeParty = async (id: string, kind: string, roleName: string, subject: string): Promise<Party> => {
      const kp = nacl.sign.keyPair();
      const publicKeyB64 = Buffer.from(kp.publicKey).toString("base64");
      const password = randomUUID();
      await ops({
        operation: "insert", database: "flair", table: "Agent",
        records: [{ id, name: id, displayName: `display ${id}`, ...(kind ? { kind } : {}), type: "agent", role: "agent", admin: false, status: "active", publicKey: publicKeyB64, defaultTrustTier: "unverified", createdAt: now, updatedAt: now }],
      });
      await ops({ operation: "upsert", database: "flair", table: "Memory", records: [{ id: `mem-${id}`, agentId: id, content: `barrier ${id}`, visibility: "private", durability: "standard", createdAt: now }] });
      await ops({ operation: "add_user", role: roleName, username: id, password, active: true });
      const tokens = await ops({ operation: "create_authentication_tokens", username: id, password });
      const operationToken = String(tokens?.operation_token ?? "");
      if (!operationToken) throw new Error(`barrier fixture: no operation token for ${id}`);
      assertOwnInstance(harper);
      const login = await fetch(harper.opsURL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "login", username: id, password }),
        signal: AbortSignal.timeout(30_000),
      });
      const loginText = await login.text();
      const session = /hdb-session=([^;,\s]+)/.exec(login.headers.get("set-cookie") ?? "");
      if (login.status !== 200 || !session) throw new Error(`barrier fixture: login for ${id} answered ${login.status} with no session cookie: ${loginText.slice(0, 200)}`);
      await ops({ operation: "insert", database: "flair", table: "Credential", records: [{ id: `cred-idp-${id}`, principalId: id, kind: "idp", label: "barrier idp", status: "active", idpProvider: "barrier-idp", idpSubject: subject, createdAt: now }] });
      const stored = await ops({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] });
      if (stored?.[0]?.kind !== (kind || undefined) || stored?.[0]?.status !== "active") throw new Error(`barrier fixture: the Agent row ${id} did not land as ${kind || "(no kind)"}`);
      return { id, kind, publicKey: publicKeyB64, secretKey: kp.secretKey, password, operationToken, sessionId: session[1], subject };
    };
    let added = 0;
    const addParty = (label: string, kind: string, roleName = role, id?: string) => {
      ++added;
      return makeParty(id ?? `barrier-${label}-${added}-${sfx}`, kind, roleName, `barrier-sub-${label}-${added}-${sfx}`);
    };
    const surface = await makeParty(`barrier-s-${sfx}`, "surface", role, `barrier-sub-s-${sfx}`);
    const legacy = await makeParty(`barrier-l-${sfx}`, "agent", role, `barrier-sub-l-${sfx}`);
    const faultParties: Record<string, Party> = {};
    for (const f of faults) faultParties[f.name] = await makeParty(faultIds[f.name], "agent", role, `barrier-sub-fault-party-${f.name}-${sfx}`);
    // The fault subject maps to the agent control: only its Credential scan fails.
    await ops({ operation: "insert", database: "flair", table: "Credential", records: [{ id: `cred-idp-fault-${sfx}`, principalId: legacy.id, kind: "idp", label: "barrier idp", status: "active", idpProvider: "barrier-idp", idpSubject: faultSubject, createdAt: now }] });

    const host = new URL(harper.httpURL).host;
    const logFile = join(harper.installDir, "log", "hdb.log");
    const allLines = (): Map<string, string[]>[] => {
      const out: Map<string, string[]>[] = [];
      for (const text of [harper.getLog!(), existsSync(logFile) ? readFileSync(logFile, "utf8") : ""]) {
        const by = new Map<string, string[]>();
        for (const m of text.matchAll(REFUSAL_LINE)) {
          const id = JSON.parse(m[2]) as string;
          const list = by.get(id) ?? [];
          list.push(m[0]);
          by.set(id, list);
        }
        out.push(by);
      }
      return out;
    };
    // The captured output and the server log file can both carry a line; the source with
    // more lines for the principal is read (a line is never counted from both).
    const lines = (principal: string): string[] => {
      const [a, b] = allLines().map((by) => by.get(principal) ?? []);
      return a.length >= b.length ? a : b;
    };
    const layers = (principal: string) => lines(principal).map((l) => /layer=([a-z0-9-]+)/.exec(l)![1]);
    const settledLayers = async (principal: string, before: number, firstMs = 3_000): Promise<string[]> => {
      const start = Date.now();
      let last = layers(principal).length;
      let quietSince = Date.now();
      while (Date.now() - start < firstMs + 2_000) {
        await new Promise((r) => setTimeout(r, 100));
        const n = layers(principal).length;
        if (n !== last) { last = n; quietSince = Date.now(); }
        if (n > before && Date.now() - quietSince >= 300) break;
        if (n === before && Date.now() - start >= firstMs) break;
      }
      return layers(principal).slice(before);
    };
    const setKind = async (id: string, kind: string) => {
      await ops({ operation: "update", database: "flair", table: "Agent", records: [{ id, kind }] });
      const back = await ops({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["id", "kind"] });
      if (back?.[0]?.kind !== kind) throw new Error(`barrier fixture: ${id} kind did not change to ${kind}`);
    };
    const headers: BarrierFixture["headers"] = (p, credential, method, path): Record<string, string> => {
      switch (credential) {
        case "ed25519": return { Authorization: signature(p, method, path) };
        case "basic": return { Authorization: `Basic ${Buffer.from(`${p.id}:${p.password}`).toString("base64")}` };
        case "harper-token": return { Authorization: `Bearer ${p.operationToken}` };
        case "session": return { Cookie: `${sessionCookieName(host)}=${p.sessionId}` };
      }
    };
    const send: BarrierFixture["send"] = async (method, path, h, body) => {
      assertOwnInstance(harper);
      const res = await fetch(`${harper.httpURL}${path}`, {
        method,
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...h },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      const out: Record<string, string> = {};
      res.headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
      return { status: res.status, headers: out, text: await res.text() };
    };
    const upgrade: BarrierFixture["upgrade"] = (path, h, options = {}) => {
      assertOwnInstance(harper);
      const url = new URL(`${harper.httpURL}${path}`);
      return new Promise((resolve, reject) => {
        const r = httpRequest({
          host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: "GET",
          headers: {
            ...h, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from(randomUUID().slice(0, 16)).toString("base64"),
            ...(options.protocol ? { "Sec-WebSocket-Protocol": options.protocol } : {}),
          },
          timeout: 15_000,
        });
        r.on("response", (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, close: null, ended: "not-upgraded", messages: [] }));
        });
        r.on("upgrade", (res, socket, head) => {
          observeUpgradedSocket(socket, head, res.statusCode ?? 101, options).then(resolve, reject);
        });
        r.on("timeout", () => r.destroy(new Error("upgrade timed out")));
        r.on("error", reject);
        r.end();
      });
    };
    const mcpToken = (subject: string, scope = ALL_SCOPES) =>
      new SignJWT({ client_id: "barrier-client", scope })
        .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
        .setIssuer(ISSUER).setAudience(`${ISSUER}/mcp`).setSubject(subject).setIssuedAt().setExpirationTime("30m").setJti(randomUUID())
        .sign(signingKey);

    // Known-present and known-absent probes of the log channel: a signed read by the surface
    // principal is refused and logged (at whichever layer refuses it: the named cases decide the
    // layer); the same read by the agent control logs none.
    const probe = await send("GET", `/Memory/mem-${surface.id}`, headers(surface, "ed25519", "GET", `/Memory/mem-${surface.id}`));
    const got = await settledLayers(surface.id, 0, 10_000);
    if (probe.status !== 403 || got.length === 0) {
      throw new Error(`barrier fixture: the log-channel probe was not a logged refusal (answer ${probe.status} ${probe.text.slice(0, 160)}; layers ${got.join(",") || "none"})`);
    }
    const control = await send("GET", `/Memory/mem-${legacy.id}`, headers(legacy, "ed25519", "GET", `/Memory/mem-${legacy.id}`));
    if (control.status !== 200 || layers(legacy.id).length !== 0) throw new Error(`barrier fixture: the agent control was refused or logged (answer ${control.status} ${control.text.slice(0, 160)})`);

    return { harper, sfx, surface, legacy, faults: faultParties, faultSubject, ops, addParty, setKind, headers, send, upgrade, mcpToken, layers, lines, settledLayers };
  } catch (err) {
    await stopHarper(harper).catch(() => undefined);
    throw err;
  }
}
