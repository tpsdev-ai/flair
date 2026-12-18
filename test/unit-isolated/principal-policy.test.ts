/**
 * The principal policy (resources/principal-policy.ts) and entry paths'
 * calls to it, decided directly: the classification and its refusals
 * (`policy:*`), and boundary tests that drive the real entry code (the HTTP
 * gate, the resource resolver, Presence) with a surface principal, some with
 * an agent principal of the same shape as a control (`boundary:*`).
 *
 * `harper` is mocked the way test/unit/principal-deactivation.test.ts mocks
 * it; the Agent reads come from the shared agentStore.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentStore, serverStore, middlewareCapture } from "../helpers/harper-mock.js";

mock.module("harper", () => ({
  databases: {
    flair: {
      Agent: {
        get: async (id: string) => agentStore.get(id) ?? null,
        search: async function* () {},
      },
    },
  },
  server: {
    getUser: async (_user: string, _pass: string | null, _request: any) => {
      if (serverStore.getUserError) throw new Error("getUser failed");
      return serverStore.getUserResult;
    },
    // The post-authentication policy check is captured by name; the gate, registered last, is the default capture.
    http: (fn: any, opts?: any) => {
      if (opts?.name === "flair-principal-policy") postAuthCapture.value = fn;
      else middlewareCapture.value = fn;
    },
  },
  Resource: class {},
}));

const policy = await import("../../resources/principal-policy.ts");
const { agentIsAdmin, agentRecordIsAdmin } = await import("../../resources/agent-admin.ts");
const { resolveAgentAuth, isAdmin, annotatedCallerIsAdmin } = await import("../../resources/agent-auth.ts");
import { agentContext, adminContext } from "../../resources/in-process.ts";

const {
  classifyPrincipalRecord,
  requirePrincipalPolicy,
  SURFACE_PRINCIPAL_DORMANT,
  SURFACE_PRINCIPAL_DORMANT_MESSAGE,
  SURFACE_PRINCIPAL_DORMANT_BODY,
  PRINCIPAL_POLICY_INVALID,
  PRINCIPAL_MISSING,
  PRINCIPAL_POLICY_UNAVAILABLE,
  PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE,
  PRINCIPAL_POLICY_RETRY_AFTER_SECONDS,
} = policy;

const B = '{"error":"surface_principal_dormant","message":"surface principals are dormant; use a human or agent principal."}';
const M = "surface principals are dormant; use a human or agent principal.";

const reader = (rows: Record<string, unknown>) => async (id: string) => rows[id] ?? null;
const failingReader = async (_id: string): Promise<unknown> => {
  throw new Error("read failed");
};

/** Make the shared Agent store's reads throw for the duration of `fn`. */
async function withFailingAgentReads<T>(fn: () => Promise<T>): Promise<T> {
  const store = agentStore as any;
  store.get = () => {
    throw new Error("test: the Agent read failed");
  };
  try {
    return await fn();
  } finally {
    delete store.get;
  }
}

/** Presence extends the generated Presence table; give the live harper mock one before importing it. */
async function presenceResource(): Promise<any> {
  const harper: any = await import("harper");
  harper.databases.flair.Presence ??= class {};
  return (await import("../../resources/Presence.ts")).Presence;
}

let middleware: any;
const postAuthCapture = { value: null as any };
/** The post-authentication policy check (resources/auth-middleware.ts FLAIR_PRINCIPAL_POLICY_HTTP_NAME). */
async function postAuth(): Promise<any> {
  await gate();
  if (!postAuthCapture.value) throw new Error("the post-authentication policy check was not registered");
  return postAuthCapture.value;
}
/** The wire order: the gate, then Harper's authentication (which sets request.user), then the policy check. */
async function chain(req: any, harperUser: any): Promise<Response> {
  const mw = await gate();
  const post = await postAuth();
  return mw(req, (r: any) => {
    r.user = harperUser;
    return post(r, next);
  });
}

/** The policy refusals logged, by layer (a spy on console.error, reset per test). */
let policyLines: string[] = [];
let checkedAt = 0;
const realConsoleError = console.error;
/** Every policy log line, whole (each must be one line: one argument, no newline). */
let rawPolicyLines: string[] = [];
console.error = (...args: any[]) => {
  const m = /^\[flair\] principal policy refused: layer=(\S+)/.exec(String(args[0]));
  if (m) {
    policyLines.push(m[1]);
    rawPolicyLines.push(args.length === 1 && !String(args[0]).includes("\n") ? String(args[0]) : `(not one line: ${args.length} arguments)`);
  } else realConsoleError(...args);
};
/** Exactly the policy refusals logged since the last check. */
function expectLayers(layers: string[]): void {
  expect(policyLines.slice(checkedAt)).toEqual(layers);
  checkedAt = policyLines.length;
}

async function gate(): Promise<any> {
  if (!middleware) {
    await import("../../resources/auth-middleware.ts");
    middleware = middlewareCapture.value;
  }
  return middleware;
}

function request(o: { url?: string; method?: string; authorization?: string; user?: any; headers?: Record<string, string> } = {}): any {
  const headers = new Map<string, string>();
  if (o.authorization) headers.set("authorization", o.authorization);
  headers.set("host", "localhost");
  for (const [k, v] of Object.entries(o.headers ?? {})) headers.set(k.toLowerCase(), v);
  return {
    url: o.url ?? "/Memory",
    method: o.method ?? "GET",
    headers: {
      get: (name: string) => headers.get(name.toLowerCase()) ?? null,
      set: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
      delete: (name: string) => { headers.delete(name.toLowerCase()); },
      asObject: {},
    },
    user: o.user,
  };
}

let nextCalls = 0;
const next = (_req?: any) => {
  nextCalls++;
  return new Response("next", { status: 200 });
};

/** The dormant-surface REST refusal, exactly: 403, JSON content type, body B, and no next layer. */
async function expectDormantRest(res: Response, nextBefore: number, layer?: string): Promise<void> {
  expect(res.status).toBe(403);
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(await res.text()).toBe(B);
  expect(nextCalls).toBe(nextBefore);
  if (layer !== undefined) expectLayers([layer]);
}

function keyPair() {
  const kp = nacl.sign.keyPair();
  return { publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function signed(id: string, secretKey: Uint8Array, method: string, pathWithSearch: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${id}:${ts}:${nonce}:${method}:${pathWithSearch}`), secretKey);
  return `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

const superUser = (username: string) => ({ username, role: { permission: { super_user: true } } });
const plainUser = (username: string) => ({ username, role: { role: "flair_reader", permission: {} } });

const SAVED_ADMIN_AGENTS = process.env.FLAIR_ADMIN_AGENTS;
const SAVED_ADMIN_PASS = process.env.HDB_ADMIN_PASSWORD;

beforeEach(() => {
  policyLines = [];
  rawPolicyLines = [];
  checkedAt = 0;
  agentStore.clear();
  serverStore.getUserError = false;
  serverStore.getUserResult = null;
  nextCalls = 0;
});

afterEach(() => {
  if (SAVED_ADMIN_AGENTS === undefined) delete process.env.FLAIR_ADMIN_AGENTS;
  else process.env.FLAIR_ADMIN_AGENTS = SAVED_ADMIN_AGENTS;
  if (SAVED_ADMIN_PASS === undefined) delete process.env.HDB_ADMIN_PASSWORD;
  else process.env.HDB_ADMIN_PASSWORD = SAVED_ADMIN_PASS;
});

afterAll(() => {
  agentStore.clear();
  console.error = realConsoleError;
});

describe("the principal policy's decision", () => {
  test("the dormant-surface literals are the fixed refusal", () => {
    expect(SURFACE_PRINCIPAL_DORMANT).toBe("surface_principal_dormant");
    expect(SURFACE_PRINCIPAL_DORMANT_MESSAGE).toBe(M);
    expect(SURFACE_PRINCIPAL_DORMANT_BODY).toBe(B);
    const refusal = policy.principalPolicyRefusal("surface");
    expect(refusal.code).toBe("surface_principal_dormant");
    expect(refusal.statusCode).toBe(403);
    expect(refusal.message).toBe(M);
    expect(String(refusal)).toBe(`Error: ${M}`);
  });

  test("policy:legacy-record", async () => {
    // An absent kind is the legacy default only on a record that was read.
    expect(classifyPrincipalRecord({ id: "legacy" })).toEqual({ allowed: true, kind: "agent", defaulted: true });
    expect(classifyPrincipalRecord({ id: "legacy", kind: undefined })).toEqual({ allowed: true, kind: "agent", defaulted: true });
    expect(classifyPrincipalRecord({ id: "a", kind: "agent" })).toEqual({ allowed: true, kind: "agent", defaulted: false });
    expect(classifyPrincipalRecord({ id: "h", kind: "human" })).toEqual({ allowed: true, kind: "human", defaulted: false });
    // A legacy `type` field is not read.
    expect(classifyPrincipalRecord({ id: "t", type: "human" })).toEqual({ allowed: true, kind: "agent", defaulted: true });
    for (const status of ["active", "deactivated", undefined]) {
      const row = { id: "legacy", status };
      const d = await requirePrincipalPolicy("legacy", reader({ legacy: row }), { missing: "deny", layer: "unit" });
      expect(d).toEqual({ ok: true, record: row, kind: "agent" });
    }
  });

  test("policy:lookup-failed", async () => {
    for (const missing of ["deny", "allow"] as const) {
      const d = await requirePrincipalPolicy("x", failingReader, { missing, layer: "unit" });
      expect(d.ok).toBe(false);
      if (d.ok) continue;
      expect(d.refusal.code).toBe(PRINCIPAL_POLICY_UNAVAILABLE);
      expect(d.refusal.statusCode).toBe(503);
      expect(d.refusal.principalPolicy).toBe("lookup-failed");
    }
    // The failed read is logged once, attributed to its layer and principal, retryable.
    expectLayers(["unit", "unit"]);
    expect(rawPolicyLines.slice(-1)[0]).toBe('[flair] principal policy refused: layer=unit principal="x" reason=lookup-failed retryable=503 error="read failed"');
    // A failed read is not absence for the admin decision either: configured ids do not admit it.
    process.env.FLAIR_ADMIN_AGENTS = "configured-admin";
    await expect(withFailingAgentReads(() => isAdmin("configured-admin"))).rejects.toMatchObject({ code: PRINCIPAL_POLICY_UNAVAILABLE, statusCode: 503 });
    expect(await isAdmin("configured-admin")).toBe(true);
  });

  test("policy:missing-principal", async () => {
    for (const absent of [null, undefined]) {
      const d = await requirePrincipalPolicy("gone", async () => absent, { missing: "deny", layer: "unit" });
      expect(d.ok).toBe(false);
      if (!d.ok) {
        expect(d.refusal.code).toBe(PRINCIPAL_MISSING);
        expect(d.refusal.statusCode).toBe(403);
      }
    }
    // The deliberate operator/bootstrap and in-process exception is named by the caller, never a default.
    const allowed = await requirePrincipalPolicy("operator", async () => null, { missing: "allow", layer: "unit" });
    expect(allowed).toEqual({ ok: true, record: null, kind: null });
  });

  test("policy:malformed-authority", async () => {
    const values: unknown[] = [null, 5, 0, true, false, {}, ["agent"], "", "Agent", "AGENT", "Surface", "admin", "service", "agent ", "human\n"];
    for (const kind of values) {
      expect(classifyPrincipalRecord({ id: "m", kind })).toEqual({ allowed: false, reason: "malformed" });
      const d = await requirePrincipalPolicy("m", reader({ m: { id: "m", kind, status: "active" } }), { missing: "allow", layer: "unit" });
      expect(d.ok).toBe(false);
      if (!d.ok) {
        expect(d.refusal.code).toBe(PRINCIPAL_POLICY_INVALID);
        expect(d.refusal.statusCode).toBe(403);
      }
    }
    for (const record of ["a-string", 7, ["agent"]]) {
      expect(classifyPrincipalRecord(record)).toEqual({ allowed: false, reason: "malformed" });
    }
  });

  test("policy:surface-never-admin", async () => {
    process.env.FLAIR_ADMIN_AGENTS = "surface-admin";
    const rows = [
      { id: "surface-admin", kind: "surface", status: "active", role: "admin", admin: true },
      { id: "surface-admin", kind: "surface", role: "admin" },
      { id: "surface-admin", kind: "surface", admin: true },
      { id: "surface-admin", kind: "surface" },
    ];
    for (const row of rows) {
      expect(agentIsAdmin("surface-admin", row)).toBe(false);
      expect(agentRecordIsAdmin(row)).toBe(false);
      const d = await requirePrincipalPolicy("surface-admin", reader({ "surface-admin": row }), { missing: "allow", layer: "unit" });
      expect(d.ok).toBe(false);
      if (!d.ok) {
        expect(d.refusal.code).toBe(SURFACE_PRINCIPAL_DORMANT);
        expect(d.refusal.message).toBe(M);
      }
      agentStore.set("surface-admin", row);
      expect(await isAdmin("surface-admin")).toBe(false);
      // An asserted admin context for a stored surface id is refused, not elevated.
      await expect(resolveAgentAuth(adminContext("surface-admin"))).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
    }
    // Legacy controls keep their admin decisions.
    expect(agentIsAdmin("surface-admin", { id: "surface-admin", kind: "agent" })).toBe(true);
    expect(agentRecordIsAdmin({ id: "x", role: "admin" })).toBe(true);
  });

  test("policy:in-process-unregistered", async () => {
    // D5 in-process: an unregistered asserted id keeps the documented contract.
    expect(await resolveAgentAuth(agentContext("never-registered"))).toEqual({ kind: "agent", agentId: "never-registered", isAdmin: false });
    expect(await resolveAgentAuth(adminContext("never-registered-admin"))).toEqual({ kind: "agent", agentId: "never-registered-admin", isAdmin: true });
    // A registered surface id under the same constructors is refused.
    agentStore.set("stored-surface", { id: "stored-surface", kind: "surface", status: "active" });
    await expect(resolveAgentAuth(agentContext("stored-surface"))).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
  });

  test("policy:in-process-lookup-failed", async () => {
    agentStore.set("legacy-agent", { id: "legacy-agent", kind: "agent" });
    expect(await resolveAgentAuth(agentContext("legacy-agent"))).toEqual({ kind: "agent", agentId: "legacy-agent", isAdmin: false });
    for (const ctx of [agentContext("legacy-agent"), adminContext("legacy-agent"), agentContext("never-registered")]) {
      await expect(withFailingAgentReads(() => resolveAgentAuth(ctx))).rejects.toMatchObject({ code: PRINCIPAL_POLICY_UNAVAILABLE, statusCode: 503 });
    }
  });
});

describe("entry paths call the principal policy (boundary)", () => {
  const SURFACE = "surface-entry";
  const LEGACY = "legacy-entry";
  const seed = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
    agentStore.set(id, { id, kind, status: "active", publicKey: "00".repeat(32), ...extra });

  // Masked on the wire: the gate runs before Harper's authentication, so a request
  // reaches it with no request.user; a super_user Basic credential takes the
  // gate's own getUser path (boundary:basic-harper-user) instead.
  test("dormancy:entry:basic-super-user", async () => {
    const mw = await gate();
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    const n = nextCalls;
    await expectDormantRest(await mw(request({ authorization: "Basic eDp5", user: superUser(SURFACE) }), next), n, "basic-super-user");
    const legacy = request({ authorization: "Basic eDp5", user: superUser(LEGACY) });
    expect((await mw(legacy, next)).status).toBe(200);
    expect(legacy.tpsAgent).toBe(LEGACY);
  });

  test("boundary:basic-admin", async () => {
    const mw = await gate();
    process.env.HDB_ADMIN_PASSWORD = "env-pass";
    serverStore.getUserResult = superUser("admin");
    seed("admin", "surface");
    const n = nextCalls;
    await expectDormantRest(await mw(request({ authorization: "Basic " + btoa("admin:env-pass") }), next), n, "basic-admin");
    seed("admin", "agent");
    const legacy = request({ authorization: "Basic " + btoa("admin:env-pass") });
    expect((await mw(legacy, next)).status).toBe(200);
    expect(legacy.tpsAgent).toBe("admin");
  });

  test("boundary:basic-harper-user", async () => {
    const mw = await gate();
    serverStore.getUserResult = superUser(SURFACE);
    seed(SURFACE, "surface");
    const n = nextCalls;
    await expectDormantRest(await mw(request({ authorization: "Basic " + btoa(`${SURFACE}:pw`) }), next), n, "basic-harper-user");
    serverStore.getUserResult = superUser(LEGACY);
    seed(LEGACY, "agent");
    const legacy = request({ authorization: "Basic " + btoa(`${LEGACY}:pw`) });
    expect((await mw(legacy, next)).status).toBe(200);
    expect(legacy.tpsAgent).toBe(LEGACY);
  });

  test("boundary:basic-pair-bootstrap", async () => {
    const mw = await gate();
    const pairSurface = "pair-bootstrap-surface";
    const pairLegacy = "pair-bootstrap-legacy";
    serverStore.getUserResult = { username: pairSurface, active: true, role: { role: "flair_pair_initiator", permission: {} } };
    seed(pairSurface, "surface");
    const n = nextCalls;
    await expectDormantRest(await mw(request({ url: "/FederationPair", method: "POST", authorization: "Basic " + btoa(`${pairSurface}:pw`) }), next), n, "basic-pair-bootstrap");
    serverStore.getUserResult = { username: pairLegacy, active: true, role: { role: "flair_pair_initiator", permission: {} } };
    const legacy = request({ url: "/FederationPair", method: "POST", authorization: "Basic " + btoa(`${pairLegacy}:pw`) });
    expect((await mw(legacy, next)).status).toBe(200);
    expect(legacy.tpsAgent).toBe(pairLegacy);
  });

  // On a WebSocket upgrade each Basic path's own policy check refuses: the gate
  // throws the typed refusal (Harper closes 3003), logs that path's layer, and
  // calls no next layer. The same upgrade by a legacy principal is admitted by
  // that path.
  const upgrade = (o: Parameters<typeof request>[0]) => Object.assign(request({ ...o, headers: { upgrade: "websocket" } }), { isWebSocket: true });
  async function expectDormantUpgrade(mw: any, req: any, layer: string): Promise<void> {
    const n = nextCalls;
    const thrown = await Promise.resolve().then(() => mw(req, next)).then(() => null, (e: any) => e);
    expect(nextCalls, "the next layer must not be reached").toBe(n);
    expect({ code: thrown?.code, statusCode: thrown?.statusCode, message: thrown?.message, string: String(thrown) }).toEqual({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M, string: "Error: " + M });
    expectLayers([layer]);
    expect(req.tpsAgent).toBeUndefined();
    expect(req.tpsAnonymous).toBeUndefined();
  }
  async function expectAdmittedUpgrade(mw: any, req: any, principal: string): Promise<void> {
    const n = nextCalls;
    expect((await mw(req, next)).status).toBe(200);
    expect(nextCalls).toBe(n + 1);
    expect(req.tpsAgent).toBe(principal);
    expectLayers([]);
  }

  test("boundary:basic-admin-websocket", async () => {
    const mw = await gate();
    process.env.HDB_ADMIN_PASSWORD = "env-pass";
    serverStore.getUserResult = superUser("admin");
    seed("admin", "surface");
    await expectDormantUpgrade(mw, upgrade({ authorization: "Basic " + btoa("admin:env-pass") }), "basic-admin");
    seed("admin", "agent");
    await expectAdmittedUpgrade(mw, upgrade({ authorization: "Basic " + btoa("admin:env-pass") }), "admin");
  });

  test("boundary:basic-harper-user-websocket", async () => {
    const mw = await gate();
    serverStore.getUserResult = superUser(SURFACE);
    seed(SURFACE, "surface");
    await expectDormantUpgrade(mw, upgrade({ authorization: "Basic " + btoa(`${SURFACE}:pw`) }), "basic-harper-user");
    serverStore.getUserResult = superUser(LEGACY);
    seed(LEGACY, "agent");
    await expectAdmittedUpgrade(mw, upgrade({ authorization: "Basic " + btoa(`${LEGACY}:pw`) }), LEGACY);
  });

  test("boundary:basic-pair-bootstrap-websocket", async () => {
    const mw = await gate();
    const pairSurface = "pair-bootstrap-surface";
    const pairLegacy = "pair-bootstrap-legacy";
    serverStore.getUserResult = { username: pairSurface, active: true, role: { role: "flair_pair_initiator", permission: {} } };
    seed(pairSurface, "surface");
    await expectDormantUpgrade(mw, upgrade({ url: "/FederationPair", authorization: "Basic " + btoa(`${pairSurface}:pw`) }), "basic-pair-bootstrap");
    serverStore.getUserResult = { username: pairLegacy, active: true, role: { role: "flair_pair_initiator", permission: {} } };
    await expectAdmittedUpgrade(mw, upgrade({ url: "/FederationPair", authorization: "Basic " + btoa(`${pairLegacy}:pw`) }), pairLegacy);
  });

  test("boundary:ed25519", async () => {
    const mw = await gate();
    const s = keyPair();
    seed(SURFACE, "surface", { publicKey: s.publicKey });
    const n = nextCalls;
    await expectDormantRest(await mw(request({ authorization: signed(SURFACE, s.secretKey, "GET", "/Memory"), url: "/Memory" }), next), n, "ed25519");
    // An invalid signature by the same principal is the signature refusal, not the policy's.
    const bad = await mw(request({ authorization: signed(SURFACE, keyPair().secretKey, "GET", "/Memory"), url: "/Memory" }), next);
    expect(bad.status).toBe(401);
    expect(await bad.text()).toBe('{"error":"invalid_signature"}');
  });

  test("boundary:websocket-upgrade-rejects-chain", async () => {
    // Harper's WebSocket listeners await the chain without reading its answer, so
    // on an upgrade the refusal must reject the chain (a typed refusal), never
    // resolve to a Response the listener would ignore.
    const mw = await gate();
    const s = keyPair();
    seed(SURFACE, "surface", { publicKey: s.publicKey });
    seed(LEGACY, "agent");
    const typed = { code: "surface_principal_dormant", statusCode: 403, message: M, string: "Error: " + M };
    const shape = (e: any) => ({ code: e?.code, statusCode: e?.statusCode, message: e?.message, string: String(e) });
    const n = nextCalls;
    const ed = Object.assign(request({ authorization: signed(SURFACE, s.secretKey, "GET", "/Memory"), url: "/Memory" }), { isWebSocket: true });
    expect(shape(await Promise.resolve(mw(ed, next)).then(() => null, (e) => e))).toEqual(typed);
    expectLayers(["ed25519"]);
    const token = Object.assign(request({ authorization: "Bearer harper.jwt.token" }), { isWebSocket: true });
    expect(shape(await chain(token, plainUser(SURFACE)).then(() => null, (e) => e))).toEqual(typed);
    expectLayers(["harper-token"]);
    expect(nextCalls).toBe(n);
    // The same upgrade by a legacy principal goes on to the next layer.
    const legacy = Object.assign(request({ authorization: "Bearer harper.jwt.token" }), { isWebSocket: true });
    expect((await chain(legacy, plainUser(LEGACY))).status).toBe(200);
    expectLayers([]);
  });

  test("boundary:post-auth-harper-token", async () => {
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    const n = nextCalls;
    await expectDormantRest(await chain(request({ authorization: "Bearer harper.jwt.token" }), plainUser(SURFACE)), n, "harper-token");
    const legacy = request({ authorization: "Bearer harper.jwt.token" });
    expect((await chain(legacy, plainUser(LEGACY))).status).toBe(200);
    expect(legacy.tpsAnonymous).toBe(true);
    expectLayers([]);
  });

  test("boundary:post-auth-harper-session", async () => {
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    const n = nextCalls;
    await expectDormantRest(await chain(request({}), superUser(SURFACE)), n, "harper-session");
    expect((await chain(request({}), superUser(LEGACY))).status).toBe(200);
    expectLayers([]);
  });

  test("boundary:post-auth-harper-user", async () => {
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    const n = nextCalls;
    // An ordinary Harper user's Basic credential: none of the gate's own Basic paths admits it.
    await expectDormantRest(await chain(request({ authorization: "Basic " + btoa(`${SURFACE}:pw`) }), plainUser(SURFACE)), n, "harper-user");
    expect((await chain(request({ authorization: "Basic " + btoa(`${LEGACY}:pw`) }), plainUser(LEGACY))).status).toBe(200);
    expectLayers([]);
  });

  test("boundary:post-auth-public-operation", async () => {
    seed(SURFACE, "surface");
    const n = nextCalls;
    // A non-public operation on a path the gate passes through is decided after authentication.
    await expectDormantRest(await chain(request({ url: "/OAuthToken", method: "POST", authorization: "Bearer harper.jwt.token" }), plainUser(SURFACE)), n, "harper-token");
    // A surface principal's authenticated GET /Health, its row readable, gets the next layer's 200 and no policy line.
    expect((await chain(request({ url: "/Health", method: "GET", authorization: "Bearer harper.jwt.token" }), plainUser(SURFACE))).status).toBe(200);
    expectLayers([]);
    // A stream request on a public path is not a public operation.
    const n2 = nextCalls;
    await expectDormantRest(await chain(request({ url: "/Health", method: "GET", authorization: "Bearer harper.jwt.token", headers: { accept: "text/event-stream" } }), plainUser(SURFACE)), n2, "harper-token");
    // A request the gate attributed is not decided twice.
    const post = await postAuth();
    const attributed = { ...request({ authorization: "Bearer harper.jwt.token" }), tpsAgent: LEGACY, user: plainUser(SURFACE) };
    expect((await post(attributed, next)).status).toBe(200);
    expectLayers([]);
  });

  test("boundary:public-operation-signed-get-is-anonymous", async () => {
    // A surface principal's signed GET /Health reaches the next layer as an anonymous request.
    const mw = await gate();
    const s = keyPair();
    seed(SURFACE, "surface", { publicKey: s.publicKey });
    const n = nextCalls;
    let seen: any = null;
    const res = await mw(request({ authorization: signed(SURFACE, s.secretKey, "GET", "/Health"), url: "/Health" }), (r: any) => { seen = r; return next(r); });
    expect(res.status).toBe(200);
    expect(nextCalls).toBe(n + 1);
    expect({ anonymous: seen?.tpsAnonymous, agent: seen?.tpsAgent, authorization: seen?.headers.get("authorization") }).toEqual({ anonymous: true, agent: undefined, authorization: null });
    // A Harper-authenticated surface principal on the same public operation resolves anonymous.
    const { resolveAgentAuth } = await import("../../resources/agent-auth.ts");
    expect(await resolveAgentAuth({ request: { tpsAnonymous: true, _flairPublicOperation: true, headers: { get: () => null } }, user: plainUser(SURFACE) })).toEqual({ kind: "anonymous" });
    expectLayers([]);
    // The same signed request to a protected path is refused.
    await expectDormantRest(await mw(request({ authorization: signed(SURFACE, s.secretKey, "GET", "/Memory"), url: "/Memory" }), next), n + 1, "ed25519");
  });

  test("boundary:anonymous-harper-user", async () => {
    // A stream session the gate annotated anonymous still carries the Harper user Harper authenticated.
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    await expect(resolveAgentAuth({ request: { tpsAnonymous: true, user: plainUser(SURFACE), headers: { get: () => null } } }))
      .rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
    expectLayers(["harper-user"]);
    expect(await resolveAgentAuth({ request: { tpsAnonymous: true, user: plainUser(LEGACY), headers: { get: () => null } } })).toEqual({ kind: "anonymous" });
    expectLayers([]);
  });

  test("boundary:in-process-agent", async () => {
    seed(SURFACE, "surface");
    seed(LEGACY, "agent");
    await expect(resolveAgentAuth(agentContext(SURFACE))).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
    expectLayers(["annotated"]);
    expect(await resolveAgentAuth(agentContext(LEGACY))).toEqual({ kind: "agent", agentId: LEGACY, isAdmin: false });
    expectLayers([]);
  });

  test("boundary:in-process-admin", async () => {
    seed(SURFACE, "surface", { role: "admin", admin: true });
    seed(LEGACY, "agent", { role: "admin" });
    await expect(resolveAgentAuth(adminContext(SURFACE))).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
    expectLayers(["annotated"]);
    expect(await resolveAgentAuth(adminContext(LEGACY))).toEqual({ kind: "agent", agentId: LEGACY, isAdmin: true });
    expectLayers([]);
  });

  test("dormancy:entry:ed25519-fallback", async () => {
    const s = keyPair();
    seed(SURFACE, "surface", { publicKey: s.publicKey });
    const raw = request({ authorization: signed(SURFACE, s.secretKey, "GET", "/x"), url: "/x" });
    await expect(resolveAgentAuth({ request: raw })).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT, statusCode: 403, message: M });
    // The refusal is remembered on the request, as a result is: a second resolution refuses the same way.
    await expect(resolveAgentAuth({ request: raw })).rejects.toMatchObject({ code: SURFACE_PRINCIPAL_DORMANT });
    expectLayers(["ed25519-fallback"]);
  });

  test("dormancy:entry:presence-fallback", async () => {
    const Presence = await presenceResource();
    const s = keyPair();
    seed(SURFACE, "surface", { publicKey: s.publicKey });
    const raw = request({ authorization: signed(SURFACE, s.secretKey, "POST", "/Presence"), url: "/Presence", method: "POST" });
    const res: Response = await (Presence.prototype as any).post.call({ getContext: () => ({ request: raw }) }, { activity: "idle" });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(B);
    expectLayers(["presence-fallback"]);
  });

  test("boundary:presence-annotated", async () => {
    const Presence = await presenceResource();
    seed(SURFACE, "surface");
    const ctx = agentContext(SURFACE);
    const res: Response = await (Presence.prototype as any).post.call({ getContext: () => ctx }, { activity: "idle" });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(B);
    expectLayers(["presence-annotated"]);
  });
});

// ─── MQTT SUBSCRIBE admission (subscribe-admission-policy.ts) ───────────────
import { admitSubscribe, SHARED_AGENT_USERNAME, subscribeAdmissionRefusal, SUBSCRIBE_ADMISSION, SUBSCRIBE_ADMISSION_LAYER, type SubscribeAdmissionDeps } from "../../resources/subscribe-admission-policy";

describe("subscribe admission", () => {
  const rows: Record<string, unknown> = { s: { kind: "surface" }, a: { kind: "agent" }, bad: { kind: 7 } };
  const deps = (over: Partial<SubscribeAdmissionDeps> = {}): SubscribeAdmissionDeps => ({
    read: async (id) => { if (id === "boom") throw new Error("read failed"); return rows[id] ?? null; },
    ambientContext: () => undefined,
    sharedAgentUsername: "flair-agent",
    ...over,
  });
  const withAuth = (extra: Record<string, unknown> = {}) => ({ headers: { get: (n: string) => (n === "authorization" ? "TPS-Ed25519 x" : null) }, ...extra });

  test("the shared agent username is agent-auth's FLAIR_AGENT_USERNAME", async () => {
    const real = readFileSync(join(import.meta.dir, "..", "..", "resources", "agent-auth.ts"), "utf8");
    expect(real).toContain(`export const FLAIR_AGENT_USERNAME = ${JSON.stringify(SHARED_AGENT_USERNAME)};`);
  });

  test("decides the gate's verified annotation, then the session's Harper user, on the named layer", async () => {
    expect((await subscribeAdmissionRefusal({ request: withAuth({ tpsAgent: "s" }), user: { username: "flair-agent" } }, deps()))?.code).toBe("surface_principal_dormant");
    expect((await subscribeAdmissionRefusal({ user: { username: "s" } }, deps()))?.code).toBe("surface_principal_dormant");
    expect((await subscribeAdmissionRefusal({ user: { username: "bad" } }, deps()))?.code).toBe("principal_policy_invalid");
    expect((await subscribeAdmissionRefusal({ user: { username: "boom" } }, deps()))?.statusCode).toBe(503);
    expect(await subscribeAdmissionRefusal({ request: withAuth({ tpsAgent: "a" }) }, deps())).toBeNull();
    // An operator Harper user with no Agent row keeps its identity (the deliberate exception).
    expect(await subscribeAdmissionRefusal({ user: { username: "admin" } }, deps())).toBeNull();
    expect(SUBSCRIBE_ADMISSION_LAYER).toBe("resource-subscribe");
  });

  test("a request presentsCredential accepts that resolves to no principal is refused, never anonymous", async () => {
    const r = await subscribeAdmissionRefusal({ request: withAuth(), user: { username: "flair-agent" } }, deps());
    expect({ code: r?.code, status: r?.statusCode }).toEqual({ code: "principal_unresolved", status: 403 });
    // A credential the gate verified on the request counts, whatever its header.
    expect((await subscribeAdmissionRefusal({ request: { headers: { get: () => null }, _tpsAuthVerified: true } }, deps()))?.code).toBe("principal_unresolved");
  });

  test("availability: a credential flair does not verify and Harper did not resolve is left to Harper's checks", async () => {
    // A stale Harper session cookie, and a co-hosted component's Basic or Bearer credential, that
    // resolved to no Harper user: not refused here (Harper's own permission checks decide).
    const header = (name: string, value: string) => ({ headers: { get: (n: string) => (n === name ? value : null) } });
    expect(await subscribeAdmissionRefusal({ request: header("cookie", "h_1-hdb-session=stale") }, deps())).toBeNull();
    expect(await subscribeAdmissionRefusal({ request: header("authorization", "Basic c2libGluZzpwdw==") }, deps())).toBeNull();
    expect(await subscribeAdmissionRefusal({ request: header("authorization", "Bearer sibling-token") }, deps())).toBeNull();
    expect(policyLines).toEqual([]);
    // No credential and no user: nothing to decide here (Harper's own checks decide).
    expect(await subscribeAdmissionRefusal({ request: { headers: { get: () => null } } }, deps())).toBeNull();
    expect(await subscribeAdmissionRefusal(undefined, deps())).toBeNull();
  });

  test("admitSubscribe replaces the static once, refuses before delegating, and keeps receiver and arguments", async () => {
    const calls: unknown[][] = [];
    class Base { static subscribe(this: unknown, ...args: unknown[]) { calls.push([this, ...args]); return "sub"; } }
    (Base.subscribe as any).reliesOnPrototype = true;
    class R extends Base {}
    class Alias extends R {}
    expect(admitSubscribe(R, deps())).toBe(true);
    expect(admitSubscribe(R, deps())).toBe(true);
    const d = Object.getOwnPropertyDescriptor(R, "subscribe")!;
    expect({ enumerable: d.enumerable, marker: (R as any)[SUBSCRIBE_ADMISSION], relies: (R.subscribe as any).reliesOnPrototype }).toEqual({ enumerable: true, marker: true, relies: true });
    expect(await (R as any).subscribe({ q: 1 }, { user: { username: "a" } })).toBe("sub");
    expect(calls).toEqual([[R, { q: 1 }, { user: { username: "a" } }]]);
    await expect((R as any).subscribe({ q: 2 }, { user: { username: "s" } })).rejects.toMatchObject({ code: "surface_principal_dormant", statusCode: 403 });
    expect(calls.length).toBe(1);
    // An alias that inherits the admitted static runs with its own receiver.
    expect(await (Alias as any).subscribe({ q: 3 }, { user: { username: "a" } })).toBe("sub");
    expect(calls[1][0]).toBe(Alias);
    class Table { static tableName = "T"; static subscribe() { return null; } }
    expect(admitSubscribe(Table, deps())).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(Table, SUBSCRIBE_ADMISSION)).toBe(false);
    expect(admitSubscribe(class NoSubscribe {}, deps())).toBe(false);
  });
});

// ─── Availability bound (A0): failed policy reads ──────────────────────────
describe("availability: a failed policy read", () => {
  test("availability:rest-answer is 503 with Retry-After, the stable remedy, and distinct from the dormant 403", async () => {
    const d = await requirePrincipalPolicy("x", failingReader, { missing: "allow", layer: "unit" });
    if (d.ok) throw new Error("a failed read was admitted");
    const res = policy.principalPolicyResponse(d.refusal);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS));
    expect(JSON.parse(await res.text())).toEqual({ error: "principal_policy_unavailable", message: PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE });
    const dormant = policy.principalPolicyResponse(policy.principalPolicyRefusal("surface"));
    expect({ status: dormant.status, retry: dormant.headers.get("retry-after") }).toEqual({ status: 403, retry: null });
  });

  test("availability:absent-record-is-legacy-success", async () => {
    // An absent Agent record stays a legal legacy success where the caller allows it
    // (operator/bootstrap credentials, an unregistered in-process id), and logs nothing.
    expect(await requirePrincipalPolicy("operator", async () => null, { missing: "allow", layer: "unit" })).toEqual({ ok: true, record: null, kind: null });
    expect(await resolveAgentAuth(agentContext("never-registered"))).toEqual({ kind: "agent", agentId: "never-registered", isAdmin: false });
    expect(policyLines).toEqual([]);
  });

  test("availability:no-failure-caching — the next call reads again and is admitted", async () => {
    agentStore.set("legacy-agent", { id: "legacy-agent", kind: "agent" });
    const ctx = agentContext("legacy-agent");
    await expect(withFailingAgentReads(() => resolveAgentAuth(ctx))).rejects.toMatchObject({ code: PRINCIPAL_POLICY_UNAVAILABLE, statusCode: 503 });
    expect(await resolveAgentAuth(ctx)).toEqual({ kind: "agent", agentId: "legacy-agent", isAdmin: false });
  });

  test("availability:thrown refusal carries Retry-After onto the request's response headers", async () => {
    const set = new Map<string, string>();
    const responseHeaders = { set: (k: string, v: string) => { set.set(k, v); } };
    const ctx = { request: { tpsAgent: "legacy-agent", responseHeaders } };
    agentStore.set("legacy-agent", { id: "legacy-agent", kind: "agent" });
    await expect(withFailingAgentReads(() => resolveAgentAuth(ctx))).rejects.toMatchObject({ statusCode: 503 });
    expect(set.get("Retry-After")).toBe(String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS));
    // A dormant refusal sets no Retry-After.
    set.clear();
    agentStore.set("legacy-agent", { id: "legacy-agent", kind: "surface" });
    await expect(resolveAgentAuth(ctx)).rejects.toMatchObject({ statusCode: 403 });
    expect(set.size).toBe(0);
  });

  test("availability:allow-hook-denial — a failed read inside a resource hook is answered as the retryable refusal", async () => {
    // Harper answers any allow* throw as a generic 401/403; the post-authentication
    // layer answers it as the retryable refusal when this request's policy read failed.
    const post = await postAuth();
    const responseHeaders = { set: (_k: string, _v: string) => {} };
    const hookDenial = (status: number) => async (r: any) => {
      nextCalls++;
      await resolveAgentAuth({ request: r }).catch(() => undefined);
      return new Response("Unauthorized", { status });
    };
    agentStore.set("legacy-agent", { id: "legacy-agent", kind: "agent" });
    for (const status of [401, 403]) {
      const req = { ...request(), tpsAgent: "legacy-agent", responseHeaders };
      const res: Response = await withFailingAgentReads(() => post(req, hookDenial(status)));
      expect({ status: res.status, retry: res.headers.get("retry-after"), body: JSON.parse(await res.text()) })
        .toEqual({ status: 503, retry: String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS), body: { error: PRINCIPAL_POLICY_UNAVAILABLE, message: PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE } });
      expectLayers(["annotated"]);
    }
    // Any other answer is kept: a success, and a denial with no failed read.
    const ok = { ...request(), tpsAgent: "legacy-agent", responseHeaders };
    const kept: Response = await withFailingAgentReads(() => post(ok, async (r: any) => {
      await resolveAgentAuth({ request: r }).catch(() => undefined);
      return new Response("fine", { status: 200 });
    }));
    expect(kept.status).toBe(200);
    expectLayers(["annotated"]);
    const plain = await post({ ...request(), tpsAgent: "legacy-agent", responseHeaders }, async () => new Response("no", { status: 403 }));
    expect({ status: plain.status, body: await plain.text() }).toEqual({ status: 403, body: "no" });
    expectLayers([]);
  });

  test("availability:fault-injection hook fires only when enabled and only for its listed layer and principal", async () => {
    const saved = { on: process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION, list: process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL };
    try {
      const ok = reader({ p: { kind: "agent" } });
      process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL = "unit:p";
      delete process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION;
      expect((await requirePrincipalPolicy("p", ok, { missing: "deny", layer: "unit" })).ok).toBe(true);
      process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = "1";
      const d = await requirePrincipalPolicy("p", ok, { missing: "deny", layer: "unit" });
      expect(d.ok ? null : d.refusal.statusCode).toBe(503);
      expect((await requirePrincipalPolicy("p", ok, { missing: "deny", layer: "other" })).ok).toBe(true);
      expect((await requirePrincipalPolicy("q", reader({ q: { kind: "agent" } }), { missing: "deny", layer: "unit" })).ok).toBe(true);
    } finally {
      if (saved.on === undefined) delete process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION; else process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = saved.on;
      if (saved.list === undefined) delete process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL; else process.env.FLAIR_TEST_PRINCIPAL_POLICY_READ_FAIL = saved.list;
    }
  });
});

// Fault witnesses for the post-auth, public-operation, resolver, Presence,
// subscribe-admission and admin-classification reads: a failed read is the
// retryable refusal, logged under its layer.
describe("availability: fault witnesses", () => {
  const LEGACY = "legacy-fault";
  const seed = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
    agentStore.set(id, { id, kind, status: "active", publicKey: "00".repeat(32), ...extra });
  const RA = String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS);

  async function expectUnavailableRest(res: Response, nextBefore: number, layer: string): Promise<void> {
    expect({ status: res.status, retry: res.headers.get("retry-after"), body: JSON.parse(await res.text()) })
      .toEqual({ status: 503, retry: RA, body: { error: "principal_policy_unavailable", message: PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE } });
    expect(nextCalls).toBe(nextBefore);
    expectLayers([layer]);
  }

  test("fault:post-auth-harper-token / harper-session / harper-user (REST)", async () => {
    seed(LEGACY, "agent");
    for (const [req, user, layer] of [
      [request({ authorization: "Bearer harper.jwt.token" }), plainUser(LEGACY), "harper-token"],
      [request({}), superUser(LEGACY), "harper-session"],
      [request({ authorization: "Basic " + btoa(`${LEGACY}:pw`) }), plainUser(LEGACY), "harper-user"],
    ] as const) {
      const n = nextCalls;
      await expectUnavailableRest(await withFailingAgentReads(() => chain(req, user)), n, layer);
    }
    // Control: the Bearer request with a readable store goes on.
    expect((await chain(request({ authorization: "Bearer harper.jwt.token" }), plainUser(LEGACY))).status).toBe(200);
    expectLayers([]);
  });

  test("fault:post-auth on a WebSocket upgrade rejects the chain with the retryable refusal", async () => {
    seed(LEGACY, "agent");
    const n = nextCalls;
    const ws = Object.assign(request({ authorization: "Bearer harper.jwt.token" }), { isWebSocket: true });
    const err: any = await withFailingAgentReads(() => chain(ws, plainUser(LEGACY))).then(() => null, (e) => e);
    expect({ code: err?.code, statusCode: err?.statusCode }).toEqual({ code: "principal_policy_unavailable", statusCode: 503 });
    expect(nextCalls).toBe(n);
    expectLayers(["harper-token"]);
  });

  test("fault:public-operation answers the retryable refusal and dispatches no handler", async () => {
    seed(LEGACY, "agent");
    let seen: any = null;
    const viaChain = async (user: any) => {
      const mw = await gate();
      const post = await postAuth();
      return mw(request({ url: "/Health", method: "GET", authorization: "Bearer harper.jwt.token" }), (r: any) => { r.user = user; return post(r, (x: any) => { seen = x; return next(x); }); });
    };
    const n = nextCalls;
    const res = await withFailingAgentReads(() => viaChain(plainUser(LEGACY)));
    expect({ status: res.status, dispatched: seen !== null }).toEqual({ status: 503, dispatched: false });
    await expectUnavailableRest(res, n, "public-operation");
    // Control: a principal with no stored record keeps its identity on the public operation.
    expect((await viaChain(plainUser("no-record"))).status).toBe(200);
    expect({ anonymous: seen?.tpsAnonymous, user: seen?.user?.username, authorization: seen?.headers.get("authorization") }).toEqual({ anonymous: undefined, user: "no-record", authorization: "Bearer harper.jwt.token" });
    expectLayers([]);
  });

  test("fault:resolver-annotated, resolver-harper-user (in-process and stream actions)", async () => {
    seed(LEGACY, "agent");
    await expect(withFailingAgentReads(() => resolveAgentAuth(agentContext(LEGACY)))).rejects.toMatchObject({ code: "principal_policy_unavailable", statusCode: 503 });
    expectLayers(["annotated"]);
    await expect(withFailingAgentReads(() => resolveAgentAuth({ request: { tpsAnonymous: true, user: plainUser(LEGACY), headers: { get: () => null } } })))
      .rejects.toMatchObject({ code: "principal_policy_unavailable", statusCode: 503 });
    expectLayers(["harper-user"]);
  });

  test("fault:presence-annotated answers 503 with Retry-After", async () => {
    const Presence = await presenceResource();
    seed(LEGACY, "agent");
    const ctx = agentContext(LEGACY);
    const res: Response = await withFailingAgentReads(() => (Presence.prototype as any).post.call({ getContext: () => ctx }, { activity: "idle" }));
    expect({ status: res.status, retry: res.headers.get("retry-after"), code: JSON.parse(await res.text()).error }).toEqual({ status: 503, retry: RA, code: "principal_policy_unavailable" });
    expectLayers(["presence-annotated"]);
  });

  test("fault:subscribe-admission refuses with the retryable refusal", async () => {
    const deps: SubscribeAdmissionDeps = { read: async () => { throw new Error("read failed"); }, ambientContext: () => undefined, sharedAgentUsername: "flair-agent" };
    const r = await subscribeAdmissionRefusal({ user: { username: LEGACY } }, deps);
    expect({ code: r?.code, statusCode: r?.statusCode }).toEqual({ code: "principal_policy_unavailable", statusCode: 503 });
    expectLayers(["resource-subscribe"]);
  });

  test("fault:admin-classification — a failed read is the retryable refusal, configured ids included", async () => {
    process.env.FLAIR_ADMIN_AGENTS = "configured-admin";
    const refusal = { code: "principal_policy_unavailable", statusCode: 503, principalPolicy: "lookup-failed", message: PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE };
    await expect(withFailingAgentReads(() => isAdmin("configured-admin"))).rejects.toMatchObject(refusal);
    expectLayers(["admin-classification"]);
    expect(rawPolicyLines.slice(-1)[0]).toBe('[flair] principal policy refused: layer=admin-classification principal="configured-admin" reason=lookup-failed retryable=503 error="test: the Agent read failed"');
    // A caller's annotatedCallerIsAdmin propagates it; the handler answers it as the REST refusal, never false.
    const req = { tpsAgent: "configured-admin", tpsAgentIsAdmin: true };
    await expect(withFailingAgentReads(() => annotatedCallerIsAdmin(req))).rejects.toMatchObject(refusal);
    expectLayers(["admin-classification"]);
    const answered = await withFailingAgentReads(() => policy.policyDecisionOrAnswer(annotatedCallerIsAdmin(req)));
    expect(answered instanceof Response).toBe(true);
    const res = answered as Response;
    expect({ status: res.status, retry: res.headers.get("retry-after"), body: JSON.parse(await res.text()) })
      .toEqual({ status: 503, retry: RA, body: { error: "principal_policy_unavailable", message: PRINCIPAL_POLICY_UNAVAILABLE_MESSAGE } });
    expectLayers(["admin-classification"]);
    // An absent row keeps the configured ids' decision; a decision that is read passes through unchanged.
    expect(await isAdmin("configured-admin")).toBe(true);
    expect(await isAdmin("not-configured")).toBe(false);
    expect(await policy.policyDecisionOrAnswer(annotatedCallerIsAdmin(req))).toBe(true);
    expect(await policy.policyDecisionOrAnswer(annotatedCallerIsAdmin({ tpsAgent: "not-configured" }))).toBe(false);
    expectLayers([]);
    // An error that is not a policy refusal is rethrown.
    const other = new Error("not a policy refusal");
    await expect(policy.policyDecisionOrAnswer(Promise.reject(other))).rejects.toBe(other);
  });
});

// The guarded patch, inherited-post and owner-scoped write boundaries rethrow
// the policy's own refusal, instead of answering their own 500.
describe("availability: boundaries pass the policy refusal through", () => {
  test("boundary:write-policies-keep-the-policy-refusal", async () => {
    const { guardTablePatches } = await import("../../resources/table-patch-policy.ts");
    const { guardInheritedPosts } = await import("../../resources/table-post-policy.ts");
    const { admitOwnerScopedWrite } = await import("../../resources/owner-scoped-write-policy.ts");
    const refusal = policy.principalPolicyRefusal("lookup-failed");
    const dormant = policy.principalPolicyRefusal("surface");
    for (const thrown of [refusal, dormant]) {
      const resolveAuth = async () => { throw thrown; };
      class T { static tableName = "T"; doesExist() { return false; } getContext() { return {}; } async patch() { return "patched"; } async post() { return "posted"; } }
      guardTablePatches({ T } as any, { resolveAuth } as any);
      await expect((new T() as any).patch({})).rejects.toBe(thrown);
      class P { static tableName = "P"; getContext() { return {}; } async post() { return "posted"; } }
      guardInheritedPosts({ P } as any, { resolveAuth } as any);
      await expect((new (class extends P {})() as any).post({})).rejects.toBe(thrown);
      await expect(admitOwnerScopedWrite("Memory", "agentId", "PUT", { id: "m1" }, {}, { resolveAuth, readStored: () => null, unreadable: () => new Response(null, { status: 500 }), readBody: () => ({}) } as any)).rejects.toBe(thrown);
    }
    // Any other resolver failure keeps the boundary's own refusal.
    const other = new Error("not a policy refusal");
    class U { static tableName = "U"; doesExist() { return false; } getContext() { return {}; } async patch() { return "patched"; } }
    guardTablePatches({ U } as any, { resolveAuth: async () => { throw other; } } as any);
    await expect((new U() as any).patch({})).rejects.toMatchObject({ statusCode: 500 });
  });
});

// flair#2084: the kind a writer may supply (src/lib/principal-kind.ts),
// decided with the same allowlist the classifier above reads.
describe("kind: the writers' kind input", () => {
  test("kind:reject-explicit-invalid-values", async () => {
    const kinds = await import("../../src/lib/principal-kind.ts");
    const values: unknown[] = [null, false, 0, "", " ", "surface", "Surface", "Agent", "HUMAN", "agent ", "human\n", "admin", [], ["agent"], {}, { kind: "agent" }];
    for (const kind of values) {
      expect(kinds.isAgentKindInput(kind), String(kind)).toBe(false);
      const cls = classifyPrincipalRecord({ id: "k", kind });
      expect(cls.allowed, String(kind)).toBe(false);
      // The client-side reading of a stored row names the policy's own refusal code.
      expect<string | null>(kinds.storedAgentKindRefusal(kind), String(kind)).toBe(policy.principalPolicyRefusal((cls as { reason: "surface" | "malformed" }).reason).code);
    }
    expect(kinds.INVALID_AGENT_KIND).toBe("invalid_agent_kind");
    expect(kinds.invalidAgentKindMessage("surface")).toContain('"surface" is not "agent" or "human"');
  });

  test("kind:accept-legacy-values", async () => {
    const kinds = await import("../../src/lib/principal-kind.ts");
    for (const kind of [undefined, "agent", "human"]) {
      expect(kinds.isAgentKindInput(kind), String(kind)).toBe(true);
      expect(classifyPrincipalRecord({ id: "k", kind }).allowed, String(kind)).toBe(true);
      expect(kinds.storedAgentKindRefusal(kind), String(kind)).toBeNull();
    }
    expect(policy.ACTING_PRINCIPAL_KINDS).toBe(kinds.ACTING_PRINCIPAL_KINDS);
  });
});
