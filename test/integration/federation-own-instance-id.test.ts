/**
 * federation-own-instance-id.test.ts — real Harper: a pairing and a sync whose
 * `instanceId` is the receiving instance's own id are refused with 409
 * `own_instance_id`.
 *
 * Boots TWO ephemeral Harpers (test/helpers/harper-lifecycle): the RECEIVER, and
 * a COPY that holds the receiver's Instance row and key files. The copy pairs and
 * syncs with the built CLI, run in its HOME.
 *
 * Checks, against the stored rows:
 *   - a refused pairing leaves the token as it was, and the token still pairs
 *     another instance;
 *   - a batch from the own id is refused, also with a stored Peer row for it;
 *   - what the CLI prints on the copy, and that the way it names (delete the
 *     Instance row, restart, pair) gives the copy an id of its own;
 *   - a sync to a hub peer with the own id sends nothing, and the administrator
 *     can list and delete that Peer row;
 *   - a row of the copy that does not win over the receiver's by `updatedAt` leaves
 *     the receiver's row as it is (flair#3613).
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import nacl from "tweetnacl";
import { signBodyFresh } from "../../resources/federation-crypto";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";

type Row = Record<string, any>;
type Answer = { status: number; body: any };

const CLI = join(resolve(import.meta.dirname, "..", ".."), "dist", "cli.js");
const AGENT = "foi-agent";
const PEER = "flair_foi_peer";
const TOKEN = "foi-token";
const COPY_TOKEN = "foi-copy-token";
const CREATED = "2026-01-02T03:04:05.000Z";

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const peerKeys = nacl.sign.keyPair();
/** The key a sender with the receiver's id signs with. */
const senderKeys = nacl.sign.keyPair();

let receiver: HarperInstance;
let copy: HarperInstance;
let copyDir: string;
/** The receiver's id. */
let own: string;

async function send(base: string, method: string, path: string, body?: unknown, authorization?: string): Promise<Answer> {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(authorization === undefined ? {} : { Authorization: authorization }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
const asAdmin = (h: HarperInstance, method: string, path: string, body?: unknown) => send(h.httpURL, method, path, body, basicAuthOf(h));

async function ops(h: HarperInstance, operation: Row): Promise<any> {
  const res = await send(h.opsURL, "POST", "/", { database: "flair", ...operation }, basicAuthOf(h));
  expect(res.status, `${operation.operation}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
  return res.body;
}
const upsert = (h: HarperInstance, table: string, ...records: Row[]) => ops(h, { operation: "upsert", table, records });
const rows = (h: HarperInstance, table: string): Promise<Row[]> => ops(h, { operation: "sql", sql: `SELECT * FROM flair.${table}` });
const stored = async (table: string, id: string) => (await rows(receiver, table)).find((row) => row.id === id) ?? null;

/** A signed pairing request, as the spoke CLI sends it. */
const pair = (instanceId: string, keys: nacl.SignKeyPair, pairingToken?: string) =>
  send(receiver.httpURL, "POST", "/FederationPair",
    signBodyFresh({ instanceId, publicKey: b64url(keys.publicKey), role: "spoke", ...(pairingToken ? { pairingToken } : {}) }, keys.secretKey));

/** A signed batch with one change of AGENT for each given name. */
function sync(instanceId: unknown, keys: nacl.SignKeyPair, ...names: string[]): Promise<Answer> {
  const updatedAt = new Date().toISOString();
  const records = names.map((displayName) => ({ table: "Agent", id: AGENT, updatedAt, originatorInstanceId: instanceId, data: { id: AGENT, displayName, updatedAt } }));
  return send(receiver.httpURL, "POST", "/FederationSync", signBodyFresh({ instanceId, records, lamportClock: Date.now() }, keys.secretKey));
}

/** Run the built CLI on the copy, as its operator would. */
function onCopy(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)) env[name] = value;
  }
  env.HOME = copyDir;
  const at = ["--target", copy.httpURL, "--ops-target", copy.opsURL, "--admin-user", copy.admin.username, "--admin-pass-file", join(copyDir, "admin-pass")];
  const run = spawnSync(nodeBin(), [CLI, ...args, ...at], { cwd: copyDir, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

async function startCopy(): Promise<void> {
  copy = await startHarper({ installDir: copyDir });
  writeFileSync(join(copyDir, "admin-pass"), copy.admin.password, { mode: 0o600 });
}

beforeAll(async () => {
  receiver = await startHarper();
  assertOwnInstance(receiver);
  const identity = await asAdmin(receiver, "GET", "/FederationInstance");
  expect(identity.status, JSON.stringify(identity.body)).toBe(200);
  own = identity.body.id;

  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  await upsert(receiver, "PairingToken", ...[TOKEN, COPY_TOKEN].map((id) => ({ id, createdAt: CREATED, expiresAt })));
  await upsert(receiver, "Agent", { id: AGENT, name: AGENT, displayName: "stored", role: "agent", admin: false, status: "active", publicKey: b64url(nacl.sign.keyPair().publicKey), originatorInstanceId: own, createdAt: CREATED, updatedAt: CREATED });

  copyDir = mkdtempSync(join(tmpdir(), "foi-"));
  await startCopy();
  const { __createdtime__, __updatedtime__, ...row } = (await rows(receiver, "Instance"))[0];
  await upsert(copy, "Instance", row);
  cpSync(join(receiver.installDir, ".flair", "keys"), join(copyDir, ".flair", "keys"), { recursive: true });
}, HARPER_START_BUDGET_MS * 2 + 60_000);

afterAll(async () => {
  try {
    if (copy) await stopHarper(copy);
  } finally {
    if (receiver) await stopHarper(receiver);
    if (copyDir) rmSync(copyDir, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS * 2 + 30_000);

test("a pairing with the receiver's own id is refused and leaves the token to another instance", async () => {
  const token = await stored("PairingToken", TOKEN);
  const answer = await pair(own, senderKeys, TOKEN);
  expect(answer.status, JSON.stringify(answer.body)).toBe(409);
  expect(Object.keys(answer.body).sort()).toEqual(["detail", "error"]);
  expect(answer.body.error).toBe("own_instance_id");
  expect(answer.body.detail).toContain("the pairing token is unconsumed");
  expect(answer.body.detail).toContain("delete its Instance row");
  expect(await stored("PairingToken", TOKEN)).toStrictEqual(token);
  expect(await rows(receiver, "Peer")).toEqual([]);

  const other = await pair(PEER, peerKeys, TOKEN);
  expect(other.status, JSON.stringify(other.body)).toBe(200);
  expect((await rows(receiver, "Peer")).map((row) => row.id)).toEqual([PEER]);
}, 60_000);

describe("with a stored Peer row for the receiver's own id", () => {
  const ownPeer = (fields: Row = {}): Row => ({ id: own, publicKey: b64url(senderKeys.publicKey), role: "spoke", status: "paired", createdAt: CREATED, updatedAt: CREATED, ...fields });

  test.each(["spoke", "hub"])("a batch from it is refused before its records are read (role %s)", async (role) => {
    await upsert(receiver, "Peer", ownPeer({ role }));
    const [peer, agent, log] = [await stored("Peer", own), await stored("Agent", AGENT), await rows(receiver, "SyncLog")];
    // Two records with one key are refused as a batch once the records are read.
    for (const names of [["sent"], ["sent", "sent again"], []]) {
      const answer = await sync(own, senderKeys, ...names);
      expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      expect(answer.body.error).toBe("own_instance_id");
      expect(answer.body.detail).toContain("No record was read.");
    }
    // The own id in a list or an object is no id.
    for (const form of [[own], { id: own }]) {
      expect(await sync(form, senderKeys, "sent")).toEqual({ status: 400, body: { error: "instanceId and records[] required" } });
    }
    // Without a valid signature the answer does not depend on the id.
    expect((await sync(own, peerKeys, "sent")).status).toBe(401);
    expect(await stored("Peer", own)).toStrictEqual(peer);
    expect(await stored("Agent", AGENT)).toStrictEqual(agent);
    expect(await rows(receiver, "SyncLog")).toEqual(log);
  }, 60_000);

  test("a pairing without a token is refused too", async () => {
    await upsert(receiver, "Peer", ownPeer());
    const peer = await stored("Peer", own);
    const answer = await pair(own, senderKeys);
    expect([answer.status, answer.body.error]).toEqual([409, "own_instance_id"]);
    expect(await stored("Peer", own)).toStrictEqual(peer);
  }, 60_000);

  test("the receiver's own sync to it sends nothing, and its administrator lists and deletes the row", async () => {
    await upsert(receiver, "Peer", ownPeer({ role: "hub", endpoint: receiver.httpURL }));
    const log = await rows(receiver, "SyncLog");
    const { runFederationSyncOnce } = await import("../../src/cli");
    const result = await runFederationSyncOnce({ target: receiver.httpURL, opsTarget: receiver.opsURL, adminUser: receiver.admin.username, adminPass: receiver.admin.password });
    expect(result).toMatchObject({ pushed: 0, skipped: 0 });
    expect(result.error?.message).toContain("this instance's own id, so nothing was sent");
    expect(result.error?.message).toContain(`(DELETE /Peer/${own}). If this instance was made from a copy`);
    expect(result.error?.message).toContain(`(DELETE /Instance/${own}) and restart it. Then pair with the hub.`);
    expect(await rows(receiver, "SyncLog")).toEqual(log);

    const listed = async () => (await asAdmin(receiver, "GET", "/FederationPeers")).body.peers.map((peer: Row) => peer.id).sort();
    expect(await listed()).toEqual([PEER, own].sort());
    expect((await asAdmin(receiver, "DELETE", `/Peer/${own}`)).status).toBeLessThan(300);
    expect(await listed()).toEqual([PEER]);
  }, 60_000);
});

test("a batch from another peer is merged", async () => {
  const answer = await sync(PEER, peerKeys, "sent");
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(answer.body).toMatchObject({ merged: 1, refused: [] });
  expect(await stored("Agent", AGENT)).toMatchObject({ displayName: "sent", originatorInstanceId: own });
}, 60_000);

test("a copy is told what to do, and pairs and syncs with an id of its own afterwards", async () => {
  const pairCopy = () => onCopy("federation", "pair", receiver.httpURL, "--token", COPY_TOKEN);
  const refused = pairCopy();
  expect(refused.status, refused.stdout + refused.stderr).toBe(1);
  expect(refused.stderr).toContain("own_instance_id");
  expect(refused.stderr).toContain("delete its Instance row as administrator (DELETE /Instance/<id>), restart it, and pair it again");
  expect((await rows(receiver, "Peer")).map((row) => row.id)).toEqual([PEER]);
  expect(await rows(copy, "Peer")).toEqual([]);

  expect((await asAdmin(copy, "DELETE", `/Instance/${own}`)).status).toBeLessThan(300);
  await stopHarper(copy);
  await startCopy();
  const paired = pairCopy();
  expect(paired.status, paired.stdout + paired.stderr).toBe(0);
  const [identity, ...others] = await rows(copy, "Instance");
  expect(others).toEqual([]);
  expect(identity.id).not.toBe(own);
  expect((await rows(receiver, "Peer")).map((row) => row.id).sort()).toEqual([PEER, identity.id].sort());

  const id = "foi-agent-of-copy";
  expect((await asAdmin(copy, "POST", "/Agent/", { id, name: id, publicKey: b64url(nacl.sign.keyPair().publicKey) })).status).toBeLessThan(300);
  const synced = onCopy("federation", "sync");
  expect(synced.status, synced.stdout + synced.stderr).toBe(0);
  expect(await stored("Agent", id)).toMatchObject({ name: id, originatorInstanceId: identity.id });
}, 600_000);

// The copy's Instance row and Peer row are those that the test above leaves.
test("a synced row that does not win by updatedAt leaves the receiver's row and its origin as they are", async () => {
  const at = new Date().toISOString();
  const later = new Date(Date.parse(at) + 1_000).toISOString();
  const agent = (id: string, fields: Row = {}): Row => ({
    id, name: id, displayName: "stored", role: "agent", admin: false, status: "active", publicKey: "pending", originatorInstanceId: own, createdAt: CREATED, updatedAt: at, ...fields,
  });
  const memory = (content: string, updatedAt: string): Row => ({
    id: "foi-memory", agentId: AGENT, content, contentHash: `hash of ${content}`, visibility: "shared", durability: "standard",
    provenance: JSON.stringify({ v: 1, verified: { agentId: AGENT } }), originatorInstanceId: own, createdAt: CREATED, updatedAt,
  });
  await upsert(receiver, "Agent", agent("foi-equal"), agent("foi-changed"));
  await upsert(receiver, "Memory", memory("the receiver's", later));
  await upsert(copy, "Agent", agent("foi-equal"), agent("foi-changed", { displayName: "changed on the copy", updatedAt: later }));
  await upsert(copy, "Memory", memory("the copy's older one", at));
  // `SELECT *` leaves out the stamps of an Agent row, which its schema does not declare.
  const whole = async (table: string, id: string): Promise<Row> => (await ops(receiver, { operation: "search_by_id", table, ids: [id], get_attributes: ["*"] }))[0];
  const before = { agent: await whole("Agent", "foi-equal"), memory: await whole("Memory", "foi-memory") };

  const synced = onCopy("federation", "sync");
  expect(synced.status, synced.stdout + synced.stderr).toBe(0);
  expect(synced.stdout).toContain("Synced 3 records (0 skipped)");
  expect(await whole("Agent", "foi-equal")).toEqual(before.agent);
  expect(await whole("Memory", "foi-memory")).toEqual(before.memory);
  const copyId = (await rows(copy, "Instance"))[0].id;
  expect(await whole("Agent", "foi-changed")).toMatchObject({ displayName: "changed on the copy", _originatorInstanceId: copyId, _syncedFrom: copyId });

  const register = (agentId: string) => asAdmin(receiver, "POST", "/AgentKeyRegister", { agentId, publicKey: b64url(nacl.sign.keyPair().publicKey) });
  const equal = await register("foi-equal");
  expect(equal.status, JSON.stringify(equal.body)).toBe(200);
  expect(await register("foi-changed")).toMatchObject({ status: 403, body: { error: "agent_not_local" } });
}, 180_000);
