// The surface-principal barrier on a real Harper (flair#2084), with real
// credentials.
//
// Branches an earlier guard masks on the wire (the Basic super_user path that
// needs Harper to authorize before the gate, the Ed25519 fallback verifier,
// Presence's own fallback) are decided directly in
// test/unit-isolated/principal-policy.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { signBodyFresh } from "../../resources/federation-crypto";
import { HARPER_STARTUP_BUDGET_MS, HARPER_STOP_BUDGET_MS, stopHarper } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";
import { MqttClient, MQTT_REASON } from "../helpers/mqtt-client";
import {
  ALL_SCOPES, DORMANT_BODY, DORMANT_MESSAGE, ISSUER, observeUpgradedSocket, sessionCookieName, startBarrierFixture,
  type Answer, type BarrierFixture, type Party, type UpgradeAnswer,
} from "../helpers/surface-barrier-fixture";

const UNAVAILABLE_MESSAGE =
  "the principal record could not be read, so the request was refused; retry. If this persists, an operator should check that the flair Agent table is readable and look for 'principal policy refused' lines with reason=lookup-failed in the flair server log.";
const UNAVAILABLE_BODY = JSON.stringify({ error: "principal_policy_unavailable", message: UNAVAILABLE_MESSAGE });
const RETRY_AFTER = "5";
const ADMIN_REQUIRED_BODY = JSON.stringify({ error: "forbidden: admin required" });

// Fault parties: agent principals whose policy read fails at exactly one layer.
const FAULTS = [
  { name: "token", layer: "harper-token" },
  { name: "session", layer: "harper-session" },
  { name: "annotated", layer: "annotated" },
  { name: "presence", layer: "presence-annotated" },
  { name: "public", layer: "public-operation" },
  { name: "subscribe", layer: "resource-subscribe" },
  { name: "admin", layer: "admin-classification" },
] as const;

let f: BarrierFixture | undefined;

beforeAll(async () => {
  f = await startBarrierFixture(FAULTS);
}, HARPER_STARTUP_BUDGET_MS * 4);

afterAll(async () => {
  if (f) await stopHarper(f.harper);
}, HARPER_STOP_BUDGET_MS);

function fx(): BarrierFixture {
  if (!f) throw new Error("the barrier fixture did not start");
  return f;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The dormant REST refusal, exactly, with exactly `layer` logged for the surface principal. */
async function expectDormant(a: Answer, principal: string, before: number, layer: string): Promise<void> {
  expect({ status: a.status, type: a.headers["content-type"], body: a.text, retry: a.headers["retry-after"] ?? null } as Record<string, unknown>)
    .toEqual({ status: 403, type: "application/json", body: DORMANT_BODY, retry: null });
  expect(await fx().settledLayers(principal, before)).toEqual([layer]);
}

/** No policy refusal line was logged for `principal` past `before`. */
async function expectNoRefusalLine(principal: string, before: number): Promise<void> {
  await wait(300);
  expect(fx().layers(principal).slice(before)).toEqual([]);
}

/**
 * A Memory read's success: exactly 200 and the seeded row. A denial of any
 * other shape (a policy refusal, a 500, a generic AccessViolation) fails here.
 */
function expectMemoryRow(a: Answer, p: Party): void {
  expect(a.status).toBe(200);
  expect(JSON.parse(a.text)).toEqual({
    id: `mem-${p.id}`,
    agentId: p.id,
    content: `barrier ${p.id}`,
    visibility: "private",
    durability: "standard",
    createdAt: expect.any(String),
  });
}

/**
 * GET /MCPClientMetadata/<id>: the document an eligible agent's own key
 * publishes — the exact success of a handler a token, a session and an
 * ordinary Harper user can each reach (the gate answers those credentials as
 * anonymous on flair's own data resources, so Memory is not theirs to read).
 */
function expectClientMetadata(a: Answer, p: Party): void {
  expect(a.status).toBe(200);
  const doc = JSON.parse(a.text);
  expect(doc.client_id).toBe(`${ISSUER}/MCPClientMetadata/${p.id}`);
  expect(doc.client_name).toBe(p.id);
  expect(doc.jwks.keys).toHaveLength(1);
  expect({
    kty: doc.jwks.keys[0].kty,
    crv: doc.jwks.keys[0].crv,
    x: Buffer.from(String(doc.jwks.keys[0].x), "base64url").toString("base64"),
  }).toEqual({ kty: "OKP", crv: "Ed25519", x: p.publicKey });
}

/**
 * A WebSocket table subscription's success: the upgrade stayed open through
 * the window with no close frame, and the subscription delivered `row`, which
 * was written once the upgrade was answered. An upgrade that ended or errored
 * early, closed, or delivered no such row fails here.
 */
function expectSubscribed(u: UpgradeAnswer, row: { id: string; content: string }): void {
  expect({ status: u.status, close: u.close, ended: u.ended }).toEqual({ status: 101, close: null, ended: "open-through-window" });
  const delivered = u.messages
    .flatMap((m): any[] => { try { return [JSON.parse(m)]; } catch { return []; } })
    .filter((e) => e?.id === row.id)
    .map((e) => ({ type: e.type, content: e.value?.content }));
  expect(delivered).toContainEqual({ type: "put", content: row.content });
}

/** memory_search's success for `p`: the tool result carries `p`'s seeded row, its content included. */
function expectSearchRow(body: any, id: number, p: Pick<Party, "id">): void {
  expect(body.id).toBe(id);
  expect(body.result.isError).toBe(false);
  expect(body.result.structuredContent.results[0]).toMatchObject({ id: `mem-${p.id}`, agentId: p.id, content: `barrier ${p.id}` });
  expect(body.result.content[0].type).toBe("text");
}

/** A failed policy read's 503 and Retry-After, and one retryable log line at `layer`; callers check the body. */
async function expectUnavailable(a: Answer, principal: string, before: number, layer: string): Promise<void> {
  expect({ status: a.status, retry: a.headers["retry-after"] ?? null }).toEqual({ status: 503, retry: RETRY_AFTER });
  expect(await fx().settledLayers(principal, before)).toEqual([layer]);
  expect(fx().lines(principal).slice(before)[0]).toContain(`layer=${layer} principal=${JSON.stringify(principal)} reason=lookup-failed retryable=503 error=`);
}

async function rest(p: Party, credential: "ed25519" | "basic" | "harper-token" | "session", method: string, path: string, body?: unknown): Promise<Answer> {
  return fx().send(method, path, fx().headers(p, credential, method, path), body);
}

/**
 * One branch: the surface principal refused at `layer`, and the agent control's
 * same request answered by the handler with `check`'s exact success (and no
 * policy line). `check` is the handler's success answer, so a denial of an
 * eligible agent fails the branch.
 */
async function branch(
  layer: string,
  credential: "ed25519" | "basic" | "harper-token" | "session",
  method: string,
  path: (p: Party) => string,
  check: (a: Answer, p: Party) => void,
  body?: (p: Party) => unknown,
): Promise<void> {
  const x = fx();
  const sBefore = x.layers(x.surface.id).length;
  await expectDormant(await rest(x.surface, credential, method, path(x.surface), body?.(x.surface)), x.surface.id, sBefore, layer);
  const lBefore = x.layers(x.legacy.id).length;
  check(await rest(x.legacy, credential, method, path(x.legacy), body?.(x.legacy)), x.legacy);
  await expectNoRefusalLine(x.legacy.id, lBefore);
}

describe("REST authentication: the HTTP gate and the post-authentication check", () => {
  test("barrier:rest:ed25519", async () => {
    await branch("ed25519", "ed25519", "GET", (p) => `/Memory/mem-${p.id}`, expectMemoryRow);
  });

  test("barrier:rest:a2a-ed25519", async () => {
    const body = (p: Party) => ({ jsonrpc: "2.0", id: 1, method: "message/send", params: { agentId: p.id, message: { role: "user", parts: [{ kind: "text", text: "barrier" }], messageId: `m-${fx().sfx}-${p.id}` } } });
    await branch("ed25519", "ed25519", "POST", () => "/a2a", (a) => {
      // The handler's answer to a message/send it accepted: a JSON-RPC result, not an error.
      expect(a.status).toBe(200);
      expect(JSON.parse(a.text)).toEqual({
        jsonrpc: "2.0", id: 1,
        result: { type: "message", message: { role: "agent", parts: [{ text: "Message received. Task created." }] } },
      });
    }, body);
  });

  test("barrier:rest:post-auth-harper-token", async () => {
    await branch("harper-token", "harper-token", "GET", (p) => `/MCPClientMetadata/${p.id}`, expectClientMetadata);
  });

  test("barrier:rest:post-auth-harper-session", async () => {
    await branch("harper-session", "session", "GET", (p) => `/MCPClientMetadata/${p.id}`, expectClientMetadata);
  });

  test("barrier:rest:post-auth-harper-user", async () => {
    // An ordinary Harper user's Basic credential: none of the gate's own Basic paths admits it.
    await branch("harper-user", "basic", "GET", (p) => `/MCPClientMetadata/${p.id}`, expectClientMetadata);
  });

  test("barrier:rest:basic-harper-user", async () => {
    // A super_user Harper user's Basic credential takes the gate's own getUser path.
    const x = fx();
    const role = `barrier_su_${x.sfx}`;
    await x.ops({ operation: "add_role", role, permission: { super_user: true } });
    const s = await x.addParty("su-s", "surface", role);
    const l = await x.addParty("su-l", "agent", role);
    const sBefore = x.layers(s.id).length;
    await expectDormant(await rest(s, "basic", "GET", `/Memory/mem-${s.id}`), s.id, sBefore, "basic-harper-user");
    const lBefore = x.layers(l.id).length;
    expectMemoryRow(await rest(l, "basic", "GET", `/Memory/mem-${l.id}`), l);
    await expectNoRefusalLine(l.id, lBefore);
  });

  test("barrier:rest:basic-pair-bootstrap", async () => {
    const x = fx();
    await x.ops({ operation: "add_role", role: "flair_pair_initiator", permission: { super_user: false } }).catch((e: unknown) => {
      if (!/already exists/i.test(String(e))) throw e;
    });
    // The gate's pair path admits only a pair-bootstrap-<id> user on /FederationPair.
    // A first pair consumes a pairing token whose first eight characters name that
    // user (consumePairingToken's bootstrap binding), so the control's user is named
    // after its own token.
    const token = randomUUID();
    const s = await x.addParty("pair-s", "surface", "flair_pair_initiator", `pair-bootstrap-s-${x.sfx}`);
    const l = await x.addParty("pair-l", "agent", "flair_pair_initiator", `pair-bootstrap-${token.slice(0, 8)}`);
    await x.ops({ operation: "insert", database: "flair", table: "PairingToken", records: [{ id: token, createdBy: `barrier ${x.sfx}`, expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: new Date().toISOString() }] });
    const sBefore = x.layers(s.id).length;
    await expectDormant(await rest(s, "basic", "POST", "/FederationPair", { instanceId: `barrier-s-${x.sfx}`, publicKey: "AAAA" }), s.id, sBefore, "basic-pair-bootstrap");
    // The handler's success: this hub's identity handed to the new peer.
    const identity = JSON.parse(await (await fetch(`${x.harper.httpURL}/FederationInstance`, { headers: { Authorization: basicAuthOf(x.harper) } })).text());
    const body = signBodyFresh({
      instanceId: `barrier-l-${x.sfx}`,
      publicKey: Buffer.from(Buffer.from(l.publicKey, "base64")).toString("base64url"),
      role: "spoke",
      endpoint: `wss://barrier-${x.sfx}.invalid/`,
      pairingToken: token,
    }, l.secretKey);
    const lBefore = x.layers(l.id).length;
    const a = await rest(l, "basic", "POST", "/FederationPair", body);
    expect(a.status).toBe(200);
    expect(JSON.parse(a.text)).toEqual({ paired: true, instance: { id: identity.id, publicKey: identity.publicKey, role: identity.role } });
    await expectNoRefusalLine(l.id, lBefore);
  });

  test("barrier:rest:basic-admin", async () => {
    const x = fx();
    if (x.harper.admin.username !== "admin") throw new Error("the fixture's administrator is not named admin");
    const adminAuth = { Authorization: `Basic ${Buffer.from(`admin:${x.harper.admin.password}`).toString("base64")}` };
    const now = new Date().toISOString();
    await x.ops({ operation: "insert", database: "flair", table: "Agent", records: [{ id: "admin", name: "admin", kind: "surface", type: "agent", role: "admin", admin: true, status: "active", publicKey: Buffer.alloc(32, 9).toString("base64"), createdAt: now, updatedAt: now }] });
    try {
      const before = x.layers("admin").length;
      await expectDormant(await x.send("GET", `/Memory/mem-${x.legacy.id}`, adminAuth), "admin", before, "basic-admin");
      // Control: the same credential once the stored kind is agent, reading the seeded row.
      await x.setKind("admin", "agent");
      const lBefore = x.layers("admin").length;
      expectMemoryRow(await x.send("GET", `/Memory/mem-${x.legacy.id}`, adminAuth), x.legacy);
      await expectNoRefusalLine("admin", lBefore);
    } finally {
      await x.ops({ operation: "delete", database: "flair", table: "Agent", ids: ["admin"] });
    }
  });
});

describe("public operations answer a refused principal as the anonymous request", () => {
  for (const [name, credential] of [["barrier:public:ed25519-anonymized", "ed25519"], ["barrier:public:harper-token-anonymized", "harper-token"]] as const) {
    test(name, async () => {
      const x = fx();
      // The anonymous answer, and the answer to the agent control's same request (an identified caller).
      const shape = (a: Answer) => ({ status: a.status, dormant: a.text === DORMANT_BODY, cacheControl: a.headers["cache-control"] ?? null, vary: a.headers.vary ?? null });
      const anonymous = shape(await x.send("GET", "/Health", {}));
      const lBefore = x.layers(x.legacy.id).length;
      const control = await rest(x.legacy, credential, "GET", "/Health");
      const identified = shape(control);
      // The handler's success for the identified caller: the health report.
      expect(control.status).toBe(200);
      // searchReady reflects whether the search index has finished building, not who asked, so only its type is checked.
      const health = JSON.parse(control.text);
      expect(health).toMatchObject({ ok: true });
      expect(typeof health.searchReady).toBe("boolean");
      const before = x.layers(x.surface.id).length;
      const s = shape(await rest(x.surface, credential, "GET", "/Health"));
      expect(s).toEqual(anonymous);
      // The identified answer differs from the anonymous one, so the comparison above can fail.
      expect(identified).not.toEqual(anonymous);
      await wait(300);
      expect(x.layers(x.surface.id).slice(before)).toEqual([]);
      expect(x.layers(x.legacy.id).slice(lBefore)).toEqual([]);
    });
  }
});

describe("WebSocket: a refused principal's upgrade closes before any resource", () => {
  const dormantClose = { code: 3003, reason: `Error: ${DORMANT_MESSAGE}` };

  for (const [name, credential, layer, eligible] of [
    ["barrier:ws:ed25519", "ed25519", "ed25519", "subscribed"],
    ["barrier:ws:post-auth-harper-token", "harper-token", "harper-token", { status: 101, close: { code: 3000, reason: "Error: table subscriptions need an administrator credential" } }],
    ["barrier:ws:post-auth-harper-session", "session", "harper-session", { status: 101, close: { code: 3000, reason: "Error: table subscriptions need an administrator credential" } }],
  ] as const) {
    test(name, async () => {
      const x = fx();
      // A flair administrator is the one principal a table subscription admits; the
      // surface party holds the same role, so the stored kind is the only difference.
      const s = await x.addParty(`ws-${layer}-s`, "surface");
      const l = await x.addParty(`ws-${layer}-l`, "agent");
      for (const p of [s, l]) await x.ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: p.id, role: "admin" }] });
      const path = "/Memory/";
      const sBefore = x.layers(s.id).length;
      const su = await x.upgrade(path, x.headers(s, credential, "GET", path));
      expect({ status: su.status, close: su.close }).toEqual({ status: 101, close: dormantClose });
      expect(await x.settledLayers(s.id, sBefore)).toEqual([layer]);
      // The eligible principal's own answer: the ed25519 subscription stays open and
      // delivers a row written once the upgrade is answered; a token or a session is
      // answered by the admission layer's own administrator-credential close, not by
      // the barrier's.
      const lBefore = x.layers(l.id).length;
      if (eligible === "subscribed") {
        const row = { id: `mem-ws-${l.id}`, content: `barrier ws ${l.id}` };
        const write = () => x.ops({
          operation: "upsert", database: "flair", table: "Memory",
          records: [{ id: row.id, agentId: l.id, content: row.content, visibility: "private", durability: "standard", createdAt: new Date().toISOString() }],
        });
        expectSubscribed(await x.upgrade(path, x.headers(l, credential, "GET", path), { during: write }), row);
      } else {
        const lu = await x.upgrade(path, x.headers(l, credential, "GET", path));
        expect({ status: lu.status, close: lu.close }).toEqual(eligible);
      }
      await expectNoRefusalLine(l.id, lBefore);
    });
  }

  test("barrier:ws:session-recheck", async () => {
    const x = fx();
    const p = await x.addParty("ws-flip", "agent");
    const path = `/Memory/mem-${p.id}`;
    assertOwnInstance(x.harper);
    const ws = new WebSocket(`${x.harper.httpURL.replace(/^http/, "ws")}${path}`, { headers: x.headers(p, "ed25519", "GET", path) } as any);
    const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.addEventListener("close", (e: CloseEvent) => resolve({ code: e.code, reason: e.reason })));
    const opened = await Promise.race([
      new Promise<boolean>((resolve) => { ws.addEventListener("open", () => resolve(true)); ws.addEventListener("error", () => resolve(false)); }),
      wait(10_000).then(() => false),
    ]);
    try {
      expect(opened).toBe(true);
      await x.setKind(p.id, "surface");
      const before = x.layers(p.id).length;
      ws.send(JSON.stringify({ id: `mem-${p.id}`, content: "barrier recheck" }));
      const outcome = await Promise.race([closed, wait(10_000).then(() => null)]);
      expect(outcome).toEqual(dormantClose);
      expect(await x.settledLayers(p.id, before)).toEqual(["annotated"]);
    } finally {
      ws.close();
    }
  });
});

describe("MQTT over WebSocket: subscribe admission and session rechecks", () => {
  async function mqttSession(p: Party): Promise<MqttClient> {
    const x = fx();
    const { client, opened } = await MqttClient.open(`${x.harper.httpURL.replace(/^http/, "ws")}/`, x.headers(p, "ed25519", "GET", "/"));
    expect(opened && client.protocol === "mqtt").toBe(true);
    expect(await client.connect({ clientId: `barrier-${p.id}` })).toEqual({ kind: "answered", value: 0 });
    return client;
  }

  test("barrier:mqtt:table-subscribe-recheck", async () => {
    const x = fx();
    const p = await x.addParty("mqtt-table", "agent");
    // A flair administrator's table subscription is the one an eligible principal
    // can be GRANTED; the kind change below then takes it away at the recheck.
    await x.ops({ operation: "update", database: "flair", table: "Agent", records: [{ id: p.id, role: "admin" }] });
    const client = await mqttSession(p);
    try {
      const admitted = await client.subscribeDetailed([`Memory/mem-${p.id}`], 0, 10_000);
      // The eligible principal's success: the table subscription is granted.
      expect(admitted).toEqual({ kind: "answered", value: { codes: [0] } });
      await x.setKind(p.id, "surface");
      const before = x.layers(p.id).length;
      const refused = await client.subscribeDetailed([`Memory/mem-${p.id}-again`], 0, 10_000);
      expect(refused).toEqual({ kind: "answered", value: { codes: [MQTT_REASON.NOT_AUTHORIZED], reason: DORMANT_MESSAGE } });
      expect(await x.settledLayers(p.id, before)).toEqual(["annotated"]);
    } finally {
      await client.close();
    }
  });

  test("barrier:mqtt:resource-subscribe-admission", async () => {
    const x = fx();
    const p = await x.addParty("mqtt-resource", "agent");
    const client = await mqttSession(p);
    try {
      const before0 = x.layers(p.id).length;
      const admitted = await client.subscribeDetailed([`Health/kept-${p.id}`], 0, 10_000);
      expect(admitted).toEqual({ kind: "answered", value: { codes: [0], reason: undefined } });
      await wait(300);
      expect(x.layers(p.id).slice(before0)).toEqual([]);
      await x.setKind(p.id, "surface");
      const before = x.layers(p.id).length;
      const refused = await client.subscribeDetailed([`Health/fresh-${p.id}`], 0, 10_000);
      expect(refused).toEqual({ kind: "answered", value: { codes: [MQTT_REASON.NOT_AUTHORIZED], reason: DORMANT_MESSAGE } });
      expect(await x.settledLayers(p.id, before)).toEqual(["resource-subscribe"]);
    } finally {
      await client.close();
    }
  });
});

describe("native MCP", () => {
  let seq = 0;
  async function rpc(subject: string, method: string, params: unknown, notification = false): Promise<{ id: number | null; a: Answer }> {
    const x = fx();
    const id = notification ? null : ++seq;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
    if (id !== null) msg.id = id;
    const a = await x.send("POST", "/mcp", { Accept: "application/json", Authorization: `Bearer ${await x.mcpToken(subject, ALL_SCOPES)}` }, msg);
    return { id, a };
  }

  for (const [name, method, params, check] of [
    ["barrier:mcp:pre-dispatch", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "barrier", version: "1" } },
      (body: any, id: number) => expect(body).toEqual({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "flair", version: expect.any(String) } } })],
    ["barrier:mcp:tools-call", "tools/call", { name: "memory_search", arguments: { query: "barrier" } },
      // A Memory read's success inside the tool result: the seeded row.
      (body: any, id: number) => expectSearchRow(body, id, fx().legacy)],
  ] as const) {
    test(name, async () => {
      const x = fx();
      const before = x.layers(x.surface.id).length;
      const s = await rpc(x.surface.subject, method, params);
      expect({ status: s.a.status, body: JSON.parse(s.a.text) }).toEqual({ status: 200, body: { jsonrpc: "2.0", id: s.id, error: { code: -32001, message: `forbidden: ${DORMANT_MESSAGE}` } } });
      expect(await x.settledLayers(x.surface.id, before)).toEqual(["native-pre-dispatch"]);
      const lBefore = x.layers(x.legacy.id).length;
      const l = await rpc(x.legacy.subject, method, params);
      expect(l.a.status).toBe(200);
      check(JSON.parse(l.a.text), l.id!);
      await expectNoRefusalLine(x.legacy.id, lBefore);
    });
  }

  for (const [name, method, params, check] of [
    ["barrier:mcp:no-id-initialize", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "barrier", version: "1" } },
      (body: any) => expect(body).toEqual({ jsonrpc: "2.0", result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "flair", version: expect.any(String) } } })],
    ["barrier:mcp:no-id-ping", "ping", undefined,
      (body: any) => expect(body).toEqual({ jsonrpc: "2.0", result: {} })],
  ] as const) {
    test(name, async () => {
      // A request with no id: the surface principal gets no result and no error.
      const x = fx();
      const before = x.layers(x.surface.id).length;
      const s = await rpc(x.surface.subject, method, params, true);
      expect({ status: s.a.status, body: s.a.text }).toEqual({ status: 200, body: "" });
      expect(await x.settledLayers(x.surface.id, before)).toEqual(["native-pre-dispatch"]);
      // Control: the agent control's same request is answered with the method's result.
      const lBefore = x.layers(x.legacy.id).length;
      const l = await rpc(x.legacy.subject, method, params, true);
      expect(l.a.status).toBe(200);
      check(JSON.parse(l.a.text));
      await expectNoRefusalLine(x.legacy.id, lBefore);
    });
  }

  test("availability:mcp-notification-gets-no-unsolicited-error", async () => {
    const x = fx();
    const before = x.layers(x.surface.id).length;
    const s = await rpc(x.surface.subject, "notifications/initialized", undefined, true);
    expect({ status: s.a.status, body: s.a.text }).toEqual({ status: 200, body: "" });
    await wait(300);
    expect(x.layers(x.surface.id).slice(before)).toEqual([]);
  });
});

describe("availability: a failed policy read", () => {
  test("fault:rest:post-auth-harper-token", async () => {
    const x = fx();
    const p = x.faults.token;
    const before = x.layers(p.id).length;
    const a = await rest(p, "harper-token", "GET", `/Memory/mem-${p.id}`);
    expect(a.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(a, p.id, before, "harper-token");
  });

  test("fault:rest:post-auth-harper-session", async () => {
    const x = fx();
    const p = x.faults.session;
    const before = x.layers(p.id).length;
    const a = await rest(p, "session", "GET", `/Memory/mem-${p.id}`);
    expect(a.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(a, p.id, before, "harper-session");
  });

  test("fault:rest:resolver-annotated (a read and a guarded write)", async () => {
    // The gate decides on the row it verified the signature against; the resource's own
    // resolution reads the policy again, and that read fails.
    const x = fx();
    const p = x.faults.annotated;
    let before = x.layers(p.id).length;
    // The read fails inside Memory's allowRead hook, which Harper turns into a generic denial.
    const read = await rest(p, "ed25519", "GET", `/Memory/mem-${p.id}`);
    expect(read.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(read, p.id, before, "annotated");
    // The write fails inside the handler's own resolution.
    before = x.layers(p.id).length;
    const write = await rest(p, "ed25519", "PUT", `/Memory/mem-${p.id}`, { id: `mem-${p.id}`, agentId: p.id, content: "barrier write", durability: "standard" });
    expect(write.text).toContain("principal_policy_unavailable");
    expect(write.text).toContain(UNAVAILABLE_MESSAGE);
    await expectUnavailable(write, p.id, before, "annotated");
    // The row is unchanged.
    const row = await x.ops({ operation: "search_by_id", database: "flair", table: "Memory", ids: [`mem-${p.id}`], get_attributes: ["content"] });
    expect(row?.[0]?.content).toBe(`barrier ${p.id}`);
  });

  test("fault:rest:presence-annotated", async () => {
    const x = fx();
    const p = x.faults.presence;
    const before = x.layers(p.id).length;
    const a = await rest(p, "ed25519", "POST", "/Presence", { activity: "idle" });
    expect(a.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(a, p.id, before, "presence-annotated");
  });

  test("fault:rest:public-operation answers the retryable refusal and dispatches no handler", async () => {
    // Token revocation is a public operation whose handler leaves a trace: it marks the token revoked.
    const x = fx();
    const p = x.faults.public;
    const token = `barrier-revoke-${x.sfx}`;
    const id = `tok-barrier-${x.sfx}`;
    const at = new Date().toISOString();
    await x.ops({ operation: "insert", database: "flair", table: "OAuthToken", records: [{ id, tokenHash: createHash("sha256").update(token).digest("hex"), tokenType: "access", clientId: "barrier-client", principalId: x.legacy.id, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: at }] });
    const revokedAt = async () => (await x.ops({ operation: "search_by_id", database: "flair", table: "OAuthToken", ids: [id], get_attributes: ["id", "revokedAt"] }))?.[0]?.revokedAt ?? null;
    const before = x.layers(p.id).length;
    const a = await rest(p, "harper-token", "POST", "/OAuthRevoke", { token });
    expect(a.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(a, p.id, before, "public-operation");
    expect(await revokedAt()).toBe(null);
    // Control: the same request with no credential reaches the handler, which marks the token revoked.
    const anonymous = await x.send("POST", "/OAuthRevoke", {}, { token });
    expect(anonymous.status).toBe(200);
    expect(await revokedAt()).not.toBe(null);
  });

  test("fault:rest:admin-classification answers the retryable refusal, not the ordinary 403", async () => {
    // POST /MemoryReindex decides admin status from the caller's Agent row when the gate did not
    // decide it on a verified row: here, a super_user Basic credential the gate annotated.
    const x = fx();
    const role = `barrier_su_admin_${x.sfx}`;
    await x.ops({ operation: "add_role", role, permission: { super_user: true } });
    const p = x.faults.admin;
    await x.ops({ operation: "alter_user", username: p.id, role });
    // Control: a super_user whose Agent row is read and names no administrator gets the ordinary 403.
    const l = await x.addParty("adm-l", "agent", role);
    const lBefore = x.layers(l.id).length;
    const control = await rest(l, "basic", "POST", "/MemoryReindex", { dryRun: true });
    expect({ status: control.status, body: control.text }).toEqual({ status: 403, body: JSON.stringify({ error: "forbidden: admin required" }) });
    await wait(300);
    expect(x.layers(l.id).slice(lBefore)).toEqual([]);
    // The same request whose admin-classification read fails: the retryable refusal.
    const before = x.layers(p.id).length;
    const a = await rest(p, "basic", "POST", "/MemoryReindex", { dryRun: true });
    expect(a.text).toBe(UNAVAILABLE_BODY);
    await expectUnavailable(a, p.id, before, "admin-classification");
  });

  test("fault:rest:admin-classification is never treated as admin: no reindex report of another agent's memories", async () => {
    // The failed admin-classification read on a request that names another agent's memories.
    const x = fx();
    const role = `barrier_su_never_admin_${x.sfx}`;
    await x.ops({ operation: "add_role", role, permission: { super_user: true } });
    const p = x.faults.admin;
    await x.ops({ operation: "alter_user", username: p.id, role });
    const before = x.layers(p.id).length;
    const a = await rest(p, "basic", "POST", "/MemoryReindex", { agentId: x.legacy.id, dryRun: true });
    expect(await x.settledLayers(p.id, before)).toEqual(["admin-classification"]);
    // The answer is a refusal, never the reindex report an administrator gets.
    expect({
      refused: (a.status === 503 && a.text === UNAVAILABLE_BODY) || (a.status === 403 && a.text === ADMIN_REQUIRED_BODY),
      reindexReport: a.text.includes('"scanned"'),
    }).toEqual({ refused: true, reindexReport: false });
  });

  test("fault:ws:post-auth-harper-token closes with the retryable refusal, not the dormant close", async () => {
    const x = fx();
    const p = x.faults.token;
    const path = "/Memory/";
    const before = x.layers(p.id).length;
    const u = await x.upgrade(path, x.headers(p, "harper-token", "GET", path));
    // Harper closes an upgrade whose chain threw a 503 with its generic code (1011), not 3003.
    expect({ status: u.status, code: u.close?.code, reasonStart: u.close?.reason.startsWith("Error: the principal record could not be read") })
      .toEqual({ status: 101, code: 1011, reasonStart: true });
    expect(await x.settledLayers(p.id, before)).toEqual(["harper-token"]);
  });

  test("fault:mqtt:resource-subscribe-admission answers the generic failure, not not-authorized", async () => {
    const x = fx();
    const p = x.faults.subscribe;
    const { client, opened } = await MqttClient.open(`${x.harper.httpURL.replace(/^http/, "ws")}/`, x.headers(p, "ed25519", "GET", "/"));
    try {
      expect(opened && client.protocol === "mqtt").toBe(true);
      expect(await client.connect({ clientId: `barrier-fault-${p.id}` })).toEqual({ kind: "answered", value: 0 });
      const before = x.layers(p.id).length;
      const refused = await client.subscribeDetailed([`Health/fault-${p.id}`], 0, 10_000);
      expect(refused).toEqual({ kind: "answered", value: { codes: [MQTT_REASON.UNSPECIFIED_ERROR], reason: undefined } });
      expect(await x.settledLayers(p.id, before)).toEqual(["resource-subscribe"]);
    } finally {
      await client.close();
    }
  });

  test("fault:mcp:pre-dispatch answers 503 with Retry-After", async () => {
    const x = fx();
    const msg = { jsonrpc: "2.0", id: 77, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "barrier", version: "1" } } };
    const before = x.lines(x.faultSubject).length;
    const a = await x.send("POST", "/mcp", { Accept: "application/json", Authorization: `Bearer ${await x.mcpToken(x.faultSubject)}` }, msg);
    expect({ status: a.status, retry: a.headers["retry-after"] ?? null }).toEqual({ status: 503, retry: RETRY_AFTER });
    const body = JSON.parse(a.text);
    expect({ id: body.id, code: body.error?.code }).toEqual({ id: 77, code: -32000 });
    await wait(300);
    expect(x.lines(x.faultSubject).slice(before).filter((l) => l.includes("layer=native-pre-dispatch") && l.includes("reason=lookup-failed retryable=503"))).toHaveLength(1);
  });
});

describe("pins", () => {
  test("pin:admin-cookie-without-authorization-is-challenged", async () => {
    const x = fx();
    const challenge = { status: 401, auth: 'Basic realm="Flair Admin"' };
    const shape = (a: Answer): { status: number; auth: string | null } => ({ status: a.status, auth: a.headers["www-authenticate"] ?? null });
    // No credential at all: challenged in the gate.
    expect(shape(await x.send("GET", "/Admin", {}))).toEqual(challenge);
    // A session cookie Harper resolves to no session, and no Authorization header: challenged after authentication.
    const stale = `${sessionCookieName(new URL(x.harper.httpURL).host)}=stale-${x.sfx}`;
    expect(shape(await x.send("GET", "/Admin", { Cookie: stale }))).toEqual(challenge);
    // The agent control's live session cookie or operation token: challenged too.
    expect(shape(await rest(x.legacy, "session", "GET", "/Admin"))).toEqual(challenge);
    expect(shape(await rest(x.legacy, "harper-token", "GET", "/Admin"))).toEqual(challenge);
    // A Basic credential no gate path admits is decided by the resource (403, no challenge).
    const basic = await rest(x.legacy, "basic", "GET", "/Admin");
    expect(shape(basic)).toEqual({ status: 403, auth: null });
    expect(JSON.parse(basic.text)).toEqual({ type: "error:AccessViolation", code: "AccessViolation", title: "Unauthorized access to resource", status: 403, instance: "/Admin" });
    // A surface principal's live session cookie: the dormant refusal comes first.
    const before = x.layers(x.surface.id).length;
    await expectDormant(await rest(x.surface, "session", "GET", "/Admin"), x.surface.id, before, "harper-session");
  });
});

describe("the control checkers fail on the answers they exclude", () => {
  /** An unmasked server frame (RFC 6455 5.2) with FIN set. */
  function frame(opcode: number, payload: Buffer): Buffer {
    const len = payload.length < 126 ? Buffer.from([payload.length]) : Buffer.from([126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([Buffer.from([0x80 | opcode]), len, payload]);
  }
  const row = { id: "mem-ws-check", content: "barrier ws check" };
  const delivery = frame(0x1, Buffer.from(JSON.stringify({ type: "put", id: row.id, value: { id: row.id, content: row.content } })));

  /** The reader's answer for a socket that delivers `row` during the window and then does `then` to it. */
  async function observe(then: (socket: PassThrough) => void): Promise<UpgradeAnswer> {
    const socket = new PassThrough();
    return observeUpgradedSocket(socket, undefined, 101, {
      windowMs: 300,
      during: async () => {
        socket.write(delivery);
        await wait(20);
        then(socket);
      },
    });
  }

  test("check:ws-subscribed passes a socket that stays open through the window and delivers the row", async () => {
    const u = await observe(() => undefined);
    expect({ ended: u.ended, close: u.close }).toEqual({ ended: "open-through-window", close: null });
    expectSubscribed(u, row);
  });

  test("check:ws-subscribed fails a socket that ends early, even after delivering the row", async () => {
    const u = await observe((s) => s.end());
    // The status and close alone match an admitted subscription; `ended` tells them apart.
    expect({ status: u.status, close: u.close, ended: u.ended, delivered: u.messages.length }).toEqual({ status: 101, close: null, ended: "socket-ended", delivered: 1 });
    expect(() => expectSubscribed(u, row)).toThrow();
  });

  test("check:ws-subscribed fails a socket that errors early, even after delivering the row", async () => {
    const u = await observe((s) => s.destroy(new Error("barrier check: connection reset")));
    expect({ status: u.status, close: u.close, ended: u.ended, delivered: u.messages.length }).toEqual({ status: 101, close: null, ended: "socket-error", delivered: 1 });
    expect(() => expectSubscribed(u, row)).toThrow();
  });

  test("check:ws-subscribed fails a close frame and an open socket that delivers no row", async () => {
    const reason = Buffer.from("Error: barrier check");
    const code = Buffer.alloc(2);
    code.writeUInt16BE(3003);
    const closed = await observe((s) => s.write(frame(0x8, Buffer.concat([code, reason]))));
    expect({ ended: closed.ended, close: closed.close }).toEqual({ ended: "close-frame", close: { code: 3003, reason: "Error: barrier check" } });
    expect(() => expectSubscribed(closed, row)).toThrow();
    const silent = new PassThrough();
    const quiet = await observeUpgradedSocket(silent, undefined, 101, { windowMs: 300 });
    expect({ ended: quiet.ended, messages: quiet.messages }).toEqual({ ended: "open-through-window", messages: [] });
    expect(() => expectSubscribed(quiet, row)).toThrow();
  });

  test("check:mcp-search-row requires the seeded content", () => {
    const p = { id: "barrier-check-l" };
    const body = (result: Record<string, unknown>) => ({
      jsonrpc: "2.0", id: 5,
      result: { isError: false, structuredContent: { results: [result] }, content: [{ type: "text", text: "{}" }] },
    });
    const seeded = { id: `mem-${p.id}`, agentId: p.id, content: `barrier ${p.id}`, visibility: "private" };
    expectSearchRow(body(seeded), 5, p);
    const { content: _content, ...missing } = seeded;
    expect(() => expectSearchRow(body(missing), 5, p)).toThrow();
    expect(() => expectSearchRow(body({ ...seeded, content: `barrier ${p.id} changed` }), 5, p)).toThrow();
  });
});
