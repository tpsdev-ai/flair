/**
 * agent-restore-2703.test.ts — flair#2703, real Harper: the `restoreAgent`
 * command of POST /AgentAdminMutation creates an archived agent that the
 * instance does not hold, and its `prepare` purpose says that the server knows
 * it.
 *
 * The cases of what is stored read the row back through the operations API and
 * compare it whole. The agents of another instance are followed by signed
 * batches of their peer.
 *
 * Build prerequisite: `bun run build`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signBodyFresh } from "../../resources/federation-crypto";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const HOME = "flair_local_2703";
/** The instance that was backed up. */
const SOURCE = "flair_source_2703";
const PEER = "flair_peer_2703";
const PAST = "2025-05-01T08:00:00.000Z";
const LATER = "2025-06-01T08:00:00.000Z";
const CONFIGURED = "a-configured";

type Row = Record<string, any>;
const peerKeys = nacl.sign.keyPair();
const secrets = new Map<string, Uint8Array>();
const pauseDir = mkdtempSync(join(tmpdir(), "flair-2703-pause-"));
let harper: HarperInstance;
/** The answer to a restore while the instance has no Instance row. */
let withoutInstanceRow: { status: number; body: any };

/** A new public key. With an id, its secret key signs for that agent. */
function publicKey(id?: string, form: "base64url" | "base64" | "hex" = "base64url"): string {
  const pair = nacl.sign.keyPair();
  if (id !== undefined) secrets.set(id, pair.secretKey);
  return Buffer.from(pair.publicKey).toString(form);
}
async function send(method: string, path: string, body: unknown, authorization?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(harper.httpURL + path, {
    method,
    headers: { "Content-Type": "application/json", ...(authorization === undefined ? {} : { Authorization: authorization }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
/** A request that the agent signs with its key. */
function signed(id: string, method: string, path: string, body?: unknown) {
  const [ts, nonce] = [String(Date.now()), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${id}:${ts}:${nonce}:${method}:${path}`), secrets.get(id)!);
  return send(method, path, body, `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`);
}
const command = (body: unknown) => send("POST", "/AgentAdminMutation", body, basicAuthOf(harper));
const restore = (agent: Row, sourceInstanceId: string | null = SOURCE) => command({ op: "restoreAgent", id: agent.id, agent, sourceInstanceId });

async function ops(operation: Row): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
    body: JSON.stringify({ database: "flair", ...operation }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
/** The stored row without Harper's own timestamps, or null. */
async function stored(id: string): Promise<Row | null> {
  const [row] = await ops({ operation: "search_by_id", table: "Agent", ids: [id], get_attributes: ["*"] });
  if (row == null) return null;
  const { __createdtime__, __updatedtime__, ...fields } = row;
  return fields;
}
/** One signed batch of the peer with one Agent record. */
async function fromPeer(data: Row): Promise<any> {
  const record = { table: "Agent", id: data.id, updatedAt: data.updatedAt, data, originatorInstanceId: PEER };
  const res = await send("POST", "/FederationSync", signBodyFresh({ instanceId: PEER, records: [record], lamportClock: Date.now() }, peerKeys.secretKey));
  expect(res.status).toBe(200);
  return res.body;
}
/** A new archived row of an agent that belongs to the source. */
const archived = (name: string, fields: Row = {}): Row => {
  const id = `${name}-${randomUUID().slice(0, 8)}`;
  return { id, name: id, role: "agent", kind: "agent", status: "active", admin: false, publicKey: publicKey(id), createdAt: PAST, updatedAt: LATER, originatorInstanceId: SOURCE, ...fields };
};

beforeAll(async () => {
  harper = await startHarper({ serverEnv: { FLAIR_ADMIN_AGENTS: CONFIGURED, FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  withoutInstanceRow = await restore(archived("a-first", { id: "a-first" }));
  await ops({ operation: "insert", table: "Instance", records: [{ id: HOME, publicKey: "made-up", role: "hub", createdAt: PAST }] });
  await ops({ operation: "insert", table: "Peer", records: [{ id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: PAST }] });
}, HARPER_START_BUDGET_MS + 60_000);
afterAll(async () => {
  try {
    if (harper) await stopHarper(harper);
  } finally {
    rmSync(pauseDir, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS + 5_000);

describe("an archived agent of the backed-up instance is stored as it was", () => {
  /** What the archive holds, and which stored fields differ from it. */
  const cases: [string, () => Row, Row?][] = [
    ["every field", () => archived("a-full", { displayName: "Full Agent", type: "agent", role: "researcher", defaultTrustTier: "corroborated", runtime: "headless", runtimeEndpoint: "http://agent.example:1", subjects: ["docs", "infra"] })],
    ["an administrator", () => archived("a-admin", { role: "admin", admin: true, defaultTrustTier: "endorsed" })],
    ["a deactivated agent", () => archived("a-deactivated", { status: "deactivated" })],
    ["a status of null, which is deactivated too", () => archived("a-null-status", { status: null })],
    ["a tier of null", () => archived("a-null-tier", { defaultTrustTier: null })],
    ["a tier that no command writes now, as older versions stored any text", () => archived("a-text-tier", { defaultTrustTier: "high" })],
    ["a human", () => archived("h-human", { kind: "human", type: "human", runtime: null })],
    ["an older row without kind, status and tier", () => { const { kind, status, admin, ...row } = archived("a-older"); return row; }],
    ["the older base64 form of a key", () => { const row = archived("a-base64"); return { ...row, publicKey: publicKey(row.id, "base64") }; }],
    ["the hex form of a key", () => { const row = archived("a-hex"); return { ...row, publicKey: publicKey(row.id, "hex") }; }],
    ["a key that is not registered yet", () => archived("a-pending", { publicKey: "pending" })],
    ["an IdP login", () => archived("h-idp", { kind: "human", publicKey: "idp:github:octo:cat" })],
    ["an MCP login", () => archived("a-mcp", { publicKey: "mcp-oauth:subject 1" })],
    ["admin: true beside another role, which made nobody an administrator", () => archived("a-mirror", { admin: true })],
    ["a creation time that is no UTC time", () => archived("a-no-time", { createdAt: "yesterday" }), { createdAt: "now" }],
    ["a creation time with an offset", () => archived("a-offset", { createdAt: "2025-05-01T08:00:00+02:00" }), { createdAt: "now" }],
    ["a field that no Agent has", () => archived("a-extra", { flairStampHome: true, note: "x" }), { flairStampHome: undefined, note: undefined }],
    ["stamps of a peer that sent a change for it", () => archived("a-stamped", { _originatorInstanceId: PEER, _syncedFrom: PEER, _syncedAt: LATER }), { _originatorInstanceId: undefined, _syncedFrom: undefined, _syncedAt: undefined }],
  ];
  test.each(cases)("%s", async (_name, make, differs = {}) => {
    const agent = make();
    const before = Date.now();
    const answer = await restore(agent);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const row = await stored(agent.id);
    expect(Date.parse(row!.updatedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(row!.updatedAt)).toBeLessThanOrEqual(Date.now());
    const expected: Row = { ...agent, ...differs, admin: agent.role === "admin", originatorInstanceId: HOME, updatedAt: row!.updatedAt };
    if (differs.createdAt === "now") expected.createdAt = row!.updatedAt;
    for (const [field, value] of Object.entries(expected)) if (value === undefined) delete expected[field];
    expect(row).toStrictEqual(expected);
    const { stored: answered, ...rest } = answer.body;
    expect(rest).toStrictEqual({ op: "restoreAgent", effect: "inserted", inserted_hashes: [agent.id], skipped_hashes: [], configured_admin: false });
    expect(answered).toMatchObject(expected);
  });

  test("without an Instance row the home is null, as for a new agent", async () => {
    expect(withoutInstanceRow.status).toBe(200);
    expect(await stored("a-first")).toMatchObject({ createdAt: PAST, originatorInstanceId: null });
  });

  test("the answer names an id that the server's configuration makes an administrator", async () => {
    const answer = await restore(archived("a-configured", { id: CONFIGURED }));
    expect([answer.status, answer.body.configured_admin, answer.body.stored.admin]).toEqual([200, true, false]);
  });
});

describe("a restored agent signs in as before", () => {
  const prepare = { op: "prepare", id: "a-new", for: "addPrincipal" };
  test.each(["base64url", "base64", "hex"] as const)("with its old key in %s form", async (form) => {
    const row = archived("a-signs");
    expect((await restore({ ...row, publicKey: publicKey(row.id, form) })).status).toBe(200);
    expect((await signed(row.id, "GET", `/Agent/${row.id}`)).status).toBe(200);
    expect((await signed(row.id, "POST", "/AgentAdminMutation", prepare)).status).toBe(403);
  });

  test.each(["deactivated", null])("not with the status %p", async (status) => {
    const row = archived("a-stays-out", { status });
    expect((await restore(row)).status).toBe(200);
    const answer = await signed(row.id, "GET", `/Agent/${row.id}`);
    expect([answer.status, answer.body.error]).toEqual([401, "principal_deactivated"]);
  });

  test("as an administrator only when its role says so", async () => {
    const [admin, mirror] = [archived("a-is-admin", { role: "admin" }), archived("a-is-not", { admin: true })];
    for (const row of [admin, mirror]) expect((await restore(row)).status).toBe(200);
    expect((await signed(admin.id, "POST", "/AgentAdminMutation", prepare)).status).toBe(200);
    expect((await signed(mirror.id, "POST", "/AgentAdminMutation", prepare)).status).toBe(403);
  });
});

describe("who may restore", () => {
  test("the operator learns from prepare that the server knows the command", async () => {
    const prepare = { op: "prepare", id: "a-unknown", for: "restoreAgent" };
    expect(await command(prepare)).toEqual({ status: 200, body: { ...prepare, protocol: 1, mode: null, version: null } });
  });

  test("an administrator agent may not, although it may add principals", async () => {
    const admin = archived("a-admin-key", { role: "admin", admin: true });
    expect((await restore(admin)).status).toBe(200);
    const agent = archived("a-by-agent");
    for (const body of [{ op: "restoreAgent", id: agent.id, agent, sourceInstanceId: SOURCE }, { op: "prepare", id: agent.id, for: "restoreAgent" }]) {
      expect(await signed(admin.id, "POST", "/AgentAdminMutation", body)).toEqual({ status: 403, body: { error: "operator_required" } });
    }
    expect((await signed(admin.id, "POST", "/AgentAdminMutation", { op: "prepare", id: agent.id, for: "addPrincipal" })).status).toBe(200);
    expect(await stored(agent.id)).toBeNull();
  });

  test("nobody without a credential, and no other agent", async () => {
    const plain = archived("a-plain-key");
    expect((await restore(plain)).status).toBe(200);
    const agent = archived("a-by-nobody");
    const body = { op: "restoreAgent", id: agent.id, agent, sourceInstanceId: SOURCE };
    expect((await send("POST", "/AgentAdminMutation", body)).status).toBe(401);
    expect(await signed(plain.id, "POST", "/AgentAdminMutation", body)).toEqual({ status: 403, body: { error: "forbidden" } });
    expect(await stored(agent.id)).toBeNull();
  });
});

describe("an id that is taken", () => {
  test("is refused and its row stays", async () => {
    const agent = archived("a-held");
    expect((await restore(agent)).status).toBe(200);
    const row = await stored(agent.id);
    expect(await restore({ ...agent, name: "other", publicKey: publicKey() })).toEqual({ status: 409, body: { error: "agent_already_exists" } });
    expect(await stored(agent.id)).toStrictEqual(row);
  });

  test("of two restores at the same moment one creates the row", async () => {
    for (let round = 0; round < 3; round++) {
      const agent = archived("a-twice");
      const answers = await Promise.all(["one", "two"].map((name) => restore({ ...agent, name })));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const won = answers.findIndex((answer) => answer.status === 200);
      expect((await stored(agent.id))!.name).toBe(["one", "two"][won]);
    }
  });
});

test("a restore waits while another create holds the creation gate", async () => {
  const point = "agent-admin-mutation-creation-after-roster";
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const first = command({ op: "insertAgent", id: "a-gate-holder", mode: "ordinary", publicKey: publicKey() });
  for (let i = 0; i < 500 && !existsSync(join(pauseDir, `paused.${point}`)); i++) await Bun.sleep(20);
  expect(existsSync(join(pauseDir, `paused.${point}`))).toBe(true);
  const agent = archived("a-waits");
  const second = restore(agent);
  await Bun.sleep(400);
  const whileHeld = await stored(agent.id);
  writeFileSync(join(pauseDir, `go.${point}`), "");
  expect([(await first).status, (await second).status]).toEqual([200, 200]);
  expect(whileHeld).toBeNull();
}, 30_000);

describe("a row that cannot be restored is refused with the name of the field, and nothing is stored", () => {
  /** 32 zero bytes in the canonical form. */
  const key = "A".repeat(43);
  const cases: [string, Row][] = [
    ["id", { id: "a-another-id" }],
    ["name", { name: undefined }], ["name", { name: "" }], ["name", { name: 5 }],
    ["kind", { kind: "surface" }], ["kind", { kind: null }],
    ["status", { status: 1 }],
    ["defaultTrustTier", { defaultTrustTier: 7 }],
    ["subjects", { subjects: "docs" }], ["subjects", { subjects: [1] }],
    ["runtime", { runtime: { name: "x" } }],
    ["publicKey", { publicKey: undefined }], ["publicKey", { publicKey: "" }], ["publicKey", { publicKey: "none" }],
    ["publicKey", { publicKey: key.slice(0, 40) }], ["publicKey", { publicKey: `${key.slice(0, 20)} ${key.slice(20)}` }],
    ["publicKey", { publicKey: "pending " }], ["publicKey", { publicKey: "Pending" }],
    ["publicKey", { publicKey: "idp:github" }], ["publicKey", { publicKey: "idp::octocat" }], ["publicKey", { publicKey: "idp::octo:cat" }], ["publicKey", { publicKey: "idp:github:" }],
    ["publicKey", { publicKey: "idp:github:octo\ncat" }], ["publicKey", { publicKey: "mcp-oauth:" }], ["publicKey", { publicKey: "mcp-oauth:a\u0000" }],
    ["publicKey", { publicKey: "other:thing" }], ["publicKey", { publicKey: "xpending" }], ["publicKey", { publicKey: "x idp:github:octocat" }],
    ["publicKey", { publicKey: "x mcp-oauth:subject" }], ["publicKey", { publicKey: "idp:git\nhub:octocat" }],
    ["publicKey", { publicKey: "idp:git\ud800hub:octocat" }], ["publicKey", { publicKey: "idp:github:octo\ud800cat" }], ["publicKey", { publicKey: "mcp-oauth:a\ud800" }],
    ["originatorInstanceId", { originatorInstanceId: 7 }],
    ["_originatorInstanceId", { _originatorInstanceId: 7 }],
    ["_syncedFrom", { _syncedAt: LATER }], ["_syncedFrom", { _syncedFrom: "", _syncedAt: LATER }], ["_syncedFrom", { _syncedFrom: 7, _syncedAt: LATER }],
    ["_syncedAt", { _syncedFrom: PEER }], ["_syncedAt", { _syncedFrom: PEER, _syncedAt: "yesterday" }], ["_syncedAt", { _syncedFrom: PEER, _syncedAt: "2025-06-01T08:00:00+02:00" }],
  ];
  test.each(cases)("%s: %j", async (field, fields) => {
    const agent = archived("a-refused");
    expect(await command({ op: "restoreAgent", id: agent.id, agent: { ...agent, ...fields }, sourceInstanceId: SOURCE }))
      .toEqual({ status: 400, body: { error: "invalid_archived_agent", field } });
    expect(await stored(agent.id)).toBeNull();
  });

  test("stamps that are null count as absent", async () => {
    const agent = archived("a-null-stamps", { _syncedFrom: null, _syncedAt: null, _originatorInstanceId: null });
    expect((await restore(agent)).status).toBe(200);
  });

  test("the command itself is a closed object", async () => {
    const agent = archived("a-closed");
    const body = { op: "restoreAgent", id: agent.id, agent, sourceInstanceId: SOURCE };
    const { sourceInstanceId, ...withoutSource } = body;
    for (const wrong of [withoutSource, { ...body, sourceInstanceId: "" }, { ...body, sourceInstanceId: 7 }, { ...body, agent: null }, { ...body, agent: [agent] }, { ...body, status: "active" }]) {
      expect(await command(wrong)).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
    }
    const long = "x".repeat(65);
    expect(await command({ ...body, id: long, agent: { ...agent, id: long } })).toEqual({ status: 400, body: { error: "invalid_agent_id" } });
    expect(await stored(agent.id)).toBeNull();
  });
});

describe("an agent of another instance stays that instance's agent", () => {
  /** The archived row of an agent that the peer sent to the source. */
  const ofPeer = (fields: Row = {}): Row =>
    archived("f-agent", { originatorInstanceId: PEER, _originatorInstanceId: PEER, _syncedFrom: PEER, _syncedAt: LATER, ...fields });
  /** What the peer sends after a change that it made between the backup and the restore. */
  const changed = (agent: Row): Row => {
    const { _originatorInstanceId, _syncedFrom, _syncedAt, ...row } = agent;
    return { ...row, displayName: "Changed", publicKey: publicKey(), updatedAt: "2025-07-01T08:00:00.000Z", originatorInstanceId: PEER };
  };

  test.each([["named", SOURCE], ["not named", null]])("its row is stored unchanged, and its peer may change it: source %s", async (_name, source) => {
    const agent = ofPeer();
    expect((await restore(agent, source)).status).toBe(200);
    expect(await stored(agent.id)).toStrictEqual(agent);
    const change = changed(agent);
    expect(await fromPeer(change)).toMatchObject({ merged: 1, refused: [] });
    expect(await stored(agent.id)).toMatchObject({ displayName: "Changed", publicKey: change.publicKey, originatorInstanceId: PEER });
  });

  test.each([["in the future", "2999-01-01T00:00:00.000Z"], ["no time", "zzz"], ["with an offset", "2025-06-01T08:00:00+02:00"], ["another form", "May 1, 2025"], ["null", null], ["absent", undefined]])("a change time that cannot be used is left out, so that a change of the peer applies: %s", async (_name, updatedAt) => {
    const agent = ofPeer({ updatedAt });
    expect((await restore(agent)).status).toBe(200);
    expect(await stored(agent.id)).not.toHaveProperty("updatedAt");
    await fromPeer(changed(agent));
    expect((await stored(agent.id))!.displayName).toBe("Changed");
  });

  test("an agent that a third instance's peer relayed keeps its home only when the archive names its source", async () => {
    const relayed = { originatorInstanceId: "flair_third_2703" };
    const [named, unnamed] = [ofPeer(relayed), ofPeer(relayed)];
    expect((await restore(named, SOURCE)).status).toBe(200);
    expect(await stored(named.id)).toStrictEqual(named);
    expect((await restore(unnamed, null)).status).toBe(200);
    const row = (await stored(unnamed.id))!;
    expect(row.originatorInstanceId).toBe(HOME);
    expect(row).not.toHaveProperty("_syncedFrom");
  });

  test("an agent without a home gets this instance as home, also with the stamps of a peer", async () => {
    for (const originatorInstanceId of [undefined, null, ""]) for (const source of [SOURCE, null]) {
      const agent = ofPeer({ originatorInstanceId });
      expect((await restore(agent, source)).status).toBe(200);
      const row = (await stored(agent.id))!;
      expect(row.originatorInstanceId).toBe(HOME);
      for (const stamp of ["_originatorInstanceId", "_syncedFrom", "_syncedAt"]) expect(row).not.toHaveProperty(stamp);
    }
  });

  test("an agent of this instance comes home, and a peer may not change its key", async () => {
    for (const source of [SOURCE, null]) {
      const agent = ofPeer({ originatorInstanceId: HOME, _syncedFrom: HOME, _originatorInstanceId: HOME });
      expect((await restore(agent, source)).status).toBe(200);
      const row = (await stored(agent.id))!;
      expect(row.originatorInstanceId).toBe(HOME);
      expect(row).not.toHaveProperty("_syncedFrom");
      expect((await fromPeer(changed(agent))).refused).toEqual([{ table: "Agent", id: agent.id, reason: "agent_identity_not_from_home" }]);
      expect((await stored(agent.id))!.publicKey).toBe(agent.publicKey);
    }
  });
});
