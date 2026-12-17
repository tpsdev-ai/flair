// The surface-principal barrier on a real Harper (flair#2084): one case per
// distinct enforcing branch, each with real credentials and the request a real
// client sends. A surface principal gets the exact dormant refusal at that
// branch's layer (read from the server's own refusal line), and a legacy
// principal sending the same request is not refused by the policy. The
// availability cases inject a failed policy read at each branch whose read is
// its own and require the retryable refusal (503 with Retry-After over HTTP),
// never a 500 and never the dormant 403.
//
// Branches an earlier guard masks on the wire (the Basic super_user path that
// needs Harper to authorize before the gate, the Ed25519 fallback verifier,
// Presence's own fallback, native MCP's mapped-principal check) are decided
// directly in test/unit/principal-policy.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { HARPER_STARTUP_BUDGET_MS, HARPER_STOP_BUDGET_MS, stopHarper } from "../helpers/harper-lifecycle";
import { assertOwnInstance } from "../helpers/own-harper-instance";
import { MqttClient, MQTT_REASON } from "../helpers/mqtt-client";
import { ALL_SCOPES, DORMANT_BODY, DORMANT_MESSAGE, sessionCookieName, startBarrierFixture, type Answer, type BarrierFixture, type Party } from "../helpers/surface-barrier-fixture";

const UNAVAILABLE_MESSAGE =
  "the principal record could not be read, so the request was refused; retry. If this persists, an operator should check that the flair Agent table is readable and look for 'principal policy refused' lines with reason=lookup-failed in the flair server log.";
const UNAVAILABLE_BODY = JSON.stringify({ error: "principal_policy_unavailable", message: UNAVAILABLE_MESSAGE });
const RETRY_AFTER = "5";
const ADMIN_REQUIRED_BODY = JSON.stringify({ error: "forbidden: admin required" });

// Fault parties: legacy principals whose policy read fails at exactly one layer.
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

/** The legacy control: not the dormant answer, and no policy line. */
async function expectAdmitted(a: Answer, principal: string, before: number): Promise<void> {
  expect(a.text).not.toBe(DORMANT_BODY);
  expect(a.status).not.toBe(500);
  await wait(300);
  expect(fx().layers(principal).slice(before)).toEqual([]);
}

/** The retryable refusal of a failed policy read, exactly, with exactly `layer` logged once, retryable. */
async function expectUnavailable(a: Answer, principal: string, before: number, layer: string): Promise<void> {
  expect({ status: a.status, retry: a.headers["retry-after"] ?? null }).toEqual({ status: 503, retry: RETRY_AFTER });
  expect(await fx().settledLayers(principal, before)).toEqual([layer]);
  expect(fx().lines(principal).slice(before)[0]).toContain(`layer=${layer} principal=${JSON.stringify(principal)} reason=lookup-failed retryable=503 error=`);
}

async function rest(p: Party, credential: "ed25519" | "basic" | "harper-token" | "session", method: string, path: string, body?: unknown): Promise<Answer> {
  return fx().send(method, path, fx().headers(p, credential, method, path), body);
}

/** One branch: the surface principal refused at `layer`, the legacy principal's same request not refused. */
async function branch(layer: string, credential: "ed25519" | "basic" | "harper-token" | "session", method: string, path: (p: Party) => string, body?: unknown): Promise<void> {
  const x = fx();
  const sBefore = x.layers(x.surface.id).length;
  await expectDormant(await rest(x.surface, credential, method, path(x.surface), body), x.surface.id, sBefore, layer);
  const lBefore = x.layers(x.legacy.id).length;
  await expectAdmitted(await rest(x.legacy, credential, method, path(x.legacy), body), x.legacy.id, lBefore);
}

describe("REST authentication: the HTTP gate and the post-authentication check", () => {
  test("barrier:rest:ed25519", async () => {
    await branch("ed25519", "ed25519", "GET", (p) => `/Memory/mem-${p.id}`);
  });

  test("barrier:rest:a2a-ed25519", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text: "barrier" }], messageId: `m-${fx().sfx}` } } };
    await branch("ed25519", "ed25519", "POST", () => "/a2a", body);
  });

  test("barrier:rest:post-auth-harper-token", async () => {
    await branch("harper-token", "harper-token", "GET", (p) => `/Memory/mem-${p.id}`);
  });

  test("barrier:rest:post-auth-harper-session", async () => {
    await branch("harper-session", "session", "GET", (p) => `/Memory/mem-${p.id}`);
  });

  test("barrier:rest:post-auth-harper-user", async () => {
    // An ordinary Harper user's Basic credential: none of the gate's own Basic paths admits it.
    await branch("harper-user", "basic", "GET", (p) => `/Memory/mem-${p.id}`);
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
    await expectAdmitted(await rest(l, "basic", "GET", `/Memory/mem-${l.id}`), l.id, lBefore);
  });

  test("barrier:rest:basic-pair-bootstrap", async () => {
    const x = fx();
    await x.ops({ operation: "add_role", role: "flair_pair_initiator", permission: { super_user: false } }).catch((e: unknown) => {
      if (!/already exists/i.test(String(e))) throw e;
    });
    // The gate's pair path admits only a pair-bootstrap-<id> user on /FederationPair.
    const s = await x.addParty("pair-s", "surface", "flair_pair_initiator", `pair-bootstrap-s-${x.sfx}`);
    const l = await x.addParty("pair-l", "agent", "flair_pair_initiator", `pair-bootstrap-l-${x.sfx}`);
    const body = { instanceId: `barrier-${x.sfx}`, publicKey: "AAAA" };
    const sBefore = x.layers(s.id).length;
    await expectDormant(await rest(s, "basic", "POST", "/FederationPair", body), s.id, sBefore, "basic-pair-bootstrap");
    const lBefore = x.layers(l.id).length;
    await expectAdmitted(await rest(l, "basic", "POST", "/FederationPair", body), l.id, lBefore);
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
      // Control: the same credential once the stored kind is agent.
      await x.setKind("admin", "agent");
      const lBefore = x.layers("admin").length;
      await expectAdmitted(await x.send("GET", `/Memory/mem-${x.legacy.id}`, adminAuth), "admin", lBefore);
    } finally {
      await x.ops({ operation: "delete", database: "flair", table: "Agent", ids: ["admin"] });
    }
  });
});

describe("public operations answer a refused principal as the anonymous request", () => {
  for (const [name, credential] of [["barrier:public:ed25519-anonymized", "ed25519"], ["barrier:public:harper-token-anonymized", "harper-token"]] as const) {
    test(name, async () => {
      const x = fx();
      // The anonymous answer, and the answer to a legacy principal's same request (an identified caller).
      const shape = (a: Answer) => ({ status: a.status, dormant: a.text === DORMANT_BODY, cacheControl: a.headers["cache-control"] ?? null, vary: a.headers.vary ?? null });
      const anonymous = shape(await x.send("GET", "/Health", {}));
      const identified = shape(await rest(x.legacy, credential, "GET", "/Health"));
      const before = x.layers(x.surface.id).length;
      const s = shape(await rest(x.surface, credential, "GET", "/Health"));
      expect(s).toEqual(anonymous);
      // The identified answer differs from the anonymous one, so the comparison above can fail.
      expect(identified).not.toEqual(anonymous);
      await wait(300);
      expect(x.layers(x.surface.id).slice(before)).toEqual([]);
    });
  }
});

describe("WebSocket: a refused principal's upgrade closes before any resource", () => {
  const dormantClose = { code: 3003, reason: `Error: ${DORMANT_MESSAGE}` };

  for (const [name, credential, layer] of [["barrier:ws:ed25519", "ed25519", "ed25519"], ["barrier:ws:post-auth-harper-token", "harper-token", "harper-token"], ["barrier:ws:post-auth-harper-session", "session", "harper-session"]] as const) {
    test(name, async () => {
      const x = fx();
      const path = "/Memory/";
      const sBefore = x.layers(x.surface.id).length;
      const s = await x.upgrade(path, x.headers(x.surface, credential, "GET", path));
      expect(s).toEqual({ status: 101, close: dormantClose });
      expect(await x.settledLayers(x.surface.id, sBefore)).toEqual([layer]);
      const lBefore = x.layers(x.legacy.id).length;
      const l = await x.upgrade(path, x.headers(x.legacy, credential, "GET", path));
      expect(l.status).toBe(101);
      expect(l.close).not.toEqual(dormantClose);
      await wait(300);
      expect(x.layers(x.legacy.id).slice(lBefore)).toEqual([]);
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
    const client = await mqttSession(p);
    try {
      const admitted = await client.subscribeDetailed([`Memory/mem-${p.id}`], 0, 10_000);
      expect(admitted.kind === "answered" && admitted.value.reason === DORMANT_MESSAGE).toBe(false);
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

  for (const [name, method, params] of [
    ["barrier:mcp:pre-dispatch", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "barrier", version: "1" } }],
    ["barrier:mcp:tools-call", "tools/call", { name: "memory_search", arguments: { query: "barrier" } }],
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
      expect([-32001, -32000]).not.toContain(JSON.parse(l.a.text).error?.code);
      await wait(300);
      expect(x.layers(x.legacy.id).slice(lBefore)).toEqual([]);
    });
  }

  for (const [name, method, params] of [
    ["barrier:mcp:no-id-initialize", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "barrier", version: "1" } }],
    ["barrier:mcp:no-id-ping", "ping", undefined],
  ] as const) {
    test(name, async () => {
      // A request with no id: the surface principal gets no result and no error.
      const x = fx();
      const before = x.layers(x.surface.id).length;
      const s = await rpc(x.surface.subject, method, params, true);
      expect({ status: s.a.status, body: s.a.text }).toEqual({ status: 200, body: "" });
      expect(await x.settledLayers(x.surface.id, before)).toEqual(["native-pre-dispatch"]);
      // Control: the legacy principal's same request is answered with a result.
      const lBefore = x.layers(x.legacy.id).length;
      const l = await rpc(x.legacy.subject, method, params, true);
      expect(l.a.status).toBe(200);
      expect(JSON.parse(l.a.text).result).toBeDefined();
      await wait(300);
      expect(x.layers(x.legacy.id).slice(lBefore)).toEqual([]);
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

describe("availability: a failed policy read is a retryable refusal at each branch", () => {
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
    const a = await x.send("POST", "/mcp", { Accept: "application/json", Authorization: `Bearer ${await x.mcpToken(x.faultSubject)}` }, msg);
    expect({ status: a.status, retry: a.headers["retry-after"] ?? null }).toEqual({ status: 503, retry: RETRY_AFTER });
    const body = JSON.parse(a.text);
    expect({ id: body.id, code: body.error?.code }).toEqual({ id: 77, code: -32000 });
    await wait(300);
    expect(x.lines(x.faultSubject).some((l) => l.includes("layer=native-pre-dispatch") && l.includes("reason=lookup-failed retryable=503"))).toBe(true);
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
    // A legacy principal's live session cookie or operation token: challenged too.
    expect(shape(await rest(x.legacy, "session", "GET", "/Admin"))).toEqual(challenge);
    expect(shape(await rest(x.legacy, "harper-token", "GET", "/Admin"))).toEqual(challenge);
    // As on main, a Basic credential no gate path admits is decided by the resource (403, no challenge).
    expect(shape(await rest(x.legacy, "basic", "GET", "/Admin"))).toEqual({ status: 403, auth: null });
    // A surface principal's live session cookie: the dormant refusal comes first.
    const before = x.layers(x.surface.id).length;
    await expectDormant(await rest(x.surface, "session", "GET", "/Admin"), x.surface.id, before, "harper-session");
  });
});
