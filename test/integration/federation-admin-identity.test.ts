/**
 * federation-admin-identity.test.ts — real Harper: a federated Agent record
 * and the key and home of an agent that is an administrator on the receiver.
 *
 * Boots TWO ephemeral Harpers (test/helpers/harper-lifecycle):
 *   - the RECEIVER, which pins the home and one more peer and names some agent
 *     ids in FLAIR_ADMIN_AGENTS;
 *   - the HOME of the agents, a paired spoke. Its pushes go through the real
 *     push path (runFederationSyncOnce); the cases of one record sign the batch
 *     in-process with the home's key.
 *
 * Checks, against the stored rows and the receiver's admin gate:
 *   - a record of the home that names another key or home for an administrator
 *     is refused whole as agent_admin_identity_not_federated and the row stays
 *     as it is; one that names neither is merged; the administrator is one by
 *     its role or by FLAIR_ADMIN_AGENTS;
 *   - the stored key in another text form is merged and still signs in;
 *   - the same records for an agent that is no administrator are merged;
 *   - a record from another peer keeps its reason agent_identity_not_from_home,
 *     and a changed status or a stored pending key keeps its own;
 *   - the rest of a batch is merged, and the home sends a refused record once;
 *   - an agent that is no administrator any more takes the home's next record;
 *   - the operator's steps in docs/federation.md: a key changed at the home and
 *     stored on the receiver, and a key changed on the receiver.
 *
 * Fixtures are neutral; both Harpers are loopback, ephemeral and HOME-isolated.
 * Build prerequisite: `bun run build`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { signBodyFresh } from "../../resources/federation-crypto";
import { keystore } from "../../src/keystore";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";

type Row = Record<string, any>;

const sfx = Date.now().toString(36);
const RECEIVER = `flair_receiver_${sfx}`;
const HOME = `flair_home_${sfx}`;
const OTHER = `flair_other_${sfx}`;
const REASON = "agent_admin_identity_not_federated";

const homeSeed = new Uint8Array(randomBytes(32));
const peerKeys: Record<string, nacl.SignKeyPair> = {
  [HOME]: nacl.sign.keyPair.fromSeed(homeSeed),
  [OTHER]: nacl.sign.keyPair(),
};
const receiverKeys = nacl.sign.keyPair();

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

/** How the stored row is an administrator on the receiver, if it is one. */
const STANDINGS = ["role", "configured", "none"] as const;
/** The identity fields that the home's record changes. */
const CHANGES = {
  key: ["publicKey"],
  home: ["originatorInstanceId"],
  both: ["publicKey", "originatorInstanceId"],
  neither: [],
} as const;
type Standing = (typeof STANDINGS)[number];
type Change = keyof typeof CHANGES;

const idOf = (standing: Standing, change: Change) => `fai-${standing}-${change}-${sfx}`;
const CONFIGURED = (Object.keys(CHANGES) as Change[]).map((change) => idOf("configured", change));

let receiver: HarperInstance;
let home: HarperInstance;

async function send(h: HarperInstance, base: string, method: string, path: string, body?: unknown, authorization = basicAuthOf(h)): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function ops(h: HarperInstance, operation: Row): Promise<any> {
  const res = await send(h, h.opsURL, "POST", "/", { database: "flair", ...operation });
  expect(res.status, `${operation.operation}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
  return res.body;
}
const insert = (h: HarperInstance, table: string, ...records: Row[]) => ops(h, { operation: "insert", table, records });
const update = (h: HarperInstance, record: Row) => ops(h, { operation: "update", table: "Agent", records: [record] });

async function stored(id: string): Promise<Row | null> {
  const [row] = await ops(receiver, { operation: "search_by_id", table: "Agent", ids: [id], get_attributes: ["*"] });
  return row ?? null;
}

/** HTTP status of an admin-only route for a request that the agent signs. */
async function adminOnlyAs(id: string, keys: nacl.SignKeyPair): Promise<number> {
  const path = "/AgentKeyRegistration/";
  const [ts, nonce] = [String(Date.now()), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${id}:${ts}:${nonce}:GET:${path}`), keys.secretKey);
  return (await send(receiver, receiver.httpURL, "GET", path, undefined, `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`)).status;
}

/** The server's rotation command, as `flair agent rotate-key` sends it. */
async function rotate(h: HarperInstance, id: string, keys: nacl.SignKeyPair): Promise<void> {
  const command = (body: Row) => send(h, h.httpURL, "POST", "/AgentAdminMutation", body);
  const prepared = await command({ op: "prepare", id, for: "rotateKey" });
  expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
  const answer = await command({ op: "rotateKey", id, publicKey: b64url(keys.publicKey), expectedVersion: prepared.body.version });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

/** One signed batch of Agent records from a peer. */
async function batch(peer: string, ...rows: Row[]): Promise<any> {
  const records = rows.map((data) => ({ table: "Agent", id: data.id, updatedAt: data.updatedAt, originatorInstanceId: peer, data }));
  const res = await send(receiver, receiver.httpURL, "POST", "/FederationSync", signBodyFresh({ instanceId: peer, records, lamportClock: Date.now() }, peerKeys[peer].secretKey));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const refusedAs = (reason: string, ...ids: string[]) => ids.map((id) => ({ table: "Agent", id, reason }));

/** The real push of the home: its changed rows, signed by it, to the receiver. */
async function push(): Promise<{ pushed: number; skipped: number; error?: Error }> {
  const { runFederationSyncOnce } = await import("../../src/cli");
  return runFederationSyncOnce({ target: home.httpURL, opsTarget: home.opsURL, adminUser: home.admin.username, adminPass: home.admin.password });
}

/** An agent of the home, as both instances hold it a minute ago. */
function agent(id: string, keys: nacl.SignKeyPair, fields: Row = {}): Row {
  return {
    id, name: id, displayName: "before", role: "agent", admin: false, status: "active",
    publicKey: b64url(keys.publicKey), originatorInstanceId: HOME, createdAt: iso(-60_000), updatedAt: iso(-60_000), ...fields,
  };
}
const ADMIN = { role: "admin", admin: true };

beforeAll(async () => {
  // HOME is sandboxed for the test process (bunfig preload), so this seed lands
  // in an ephemeral store.
  keystore.setPrivateKeySeed(HOME, homeSeed);
  receiver = await startHarper({ serverEnv: { FLAIR_ADMIN_AGENTS: CONFIGURED.join(",") } });
  home = await startHarper();
  assertOwnInstance(receiver);
  assertOwnInstance(home);

  const createdAt = iso();
  await insert(receiver, "Instance", { id: RECEIVER, publicKey: b64url(receiverKeys.publicKey), role: "hub", createdAt });
  await insert(receiver, "Peer", ...[HOME, OTHER].map((id) => ({ id, publicKey: b64url(peerKeys[id].publicKey), role: "spoke", status: "paired", createdAt })));
  await insert(home, "Instance", { id: HOME, publicKey: b64url(peerKeys[HOME].publicKey), role: "spoke", createdAt });
  await insert(home, "Peer", { id: RECEIVER, publicKey: b64url(receiverKeys.publicKey), role: "hub", status: "paired", endpoint: receiver.httpURL, createdAt });
}, HARPER_START_BUDGET_MS * 2 + 60_000);

afterAll(async () => {
  try {
    if (home) await stopHarper(home);
  } finally {
    if (receiver) await stopHarper(receiver);
  }
}, HARPER_STOP_BUDGET_MS * 2 + 30_000);

describe.each([...STANDINGS])("a record of the home for a stored agent with admin standing: %s", (standing) => {
  test.each(Object.keys(CHANGES) as Change[])("that changes: %s", async (change) => {
    const id = idOf(standing, change);
    const [keys, sentKeys] = [nacl.sign.keyPair(), nacl.sign.keyPair()];
    await insert(receiver, "Agent", agent(id, keys, standing === "role" ? ADMIN : {}));
    const before = (await stored(id))!;
    const isAdmin = standing !== "none";
    expect(await adminOnlyAs(id, keys)).toBe(isAdmin ? 200 : 403);

    const next: Row = { publicKey: b64url(sentKeys.publicKey), originatorInstanceId: OTHER };
    const changed = Object.fromEntries(CHANGES[change].map((field) => [field, next[field]]));
    const answer = await batch(HOME, agent(id, keys, { displayName: "after", updatedAt: iso(), ...changed }));

    const row = (await stored(id))!;
    if (isAdmin && change !== "neither") {
      expect(answer.refused).toEqual(refusedAs(REASON, id));
      expect(answer.skippedReasons).toEqual({ [REASON]: 1 });
      expect(answer.merged).toBe(0);
      expect(row).toStrictEqual(before);
    } else {
      expect(answer.refused).toEqual([]);
      expect(answer.merged).toBe(1);
      expect(row).toMatchObject({
        displayName: "after", role: before.role, admin: before.admin,
        publicKey: before.publicKey, originatorInstanceId: HOME, ...changed,
      });
    }
    const keyMoved = !isAdmin && CHANGES[change].some((field) => field === "publicKey");
    expect(await adminOnlyAs(id, keys)).toBe(isAdmin ? 200 : keyMoved ? 401 : 403);
    expect(await adminOnlyAs(id, sentKeys)).toBe(keyMoved ? 403 : 401);
  }, 60_000);
});

test("a record from a peer that is not the administrator's home keeps its own reason", async () => {
  const id = `fai-other-${sfx}`;
  await insert(receiver, "Agent", agent(id, nacl.sign.keyPair(), ADMIN));
  const answer = await batch(OTHER, agent(id, nacl.sign.keyPair(), { updatedAt: iso() }));
  expect(answer.refused).toEqual(refusedAs("agent_identity_not_from_home", id));
}, 60_000);

test.each<[string, string, Row, Row]>([
  ["a changed status", "agent_status_not_federated", {}, { status: "deactivated" }],
  ["a stored pending key", "agent_pending_key_not_federated", { publicKey: "pending" }, {}],
])("a record of the home with a new key and %s keeps the reason %s", async (_what, reason, storedFields, sentFields) => {
  const id = `fai-${reason}-${sfx}`;
  await insert(receiver, "Agent", agent(id, nacl.sign.keyPair(), { ...ADMIN, ...storedFields }));
  const before = await stored(id);
  const answer = await batch(HOME, agent(id, nacl.sign.keyPair(), { displayName: "after", updatedAt: iso(), ...sentFields }));
  expect(answer.refused).toEqual(refusedAs(reason, id));
  expect(await stored(id)).toStrictEqual(before);
}, 60_000);

test("the administrator's stored key in another text form is merged, and the agent still signs in", async () => {
  const id = `fai-form-${sfx}`;
  const keys = nacl.sign.keyPair();
  const key = Buffer.from(keys.publicKey);
  await insert(receiver, "Agent", agent(id, keys, { ...ADMIN, publicKey: key.toString("hex") }));
  for (const form of ["base64url", "base64", "hex"] as const) {
    const answer = await batch(HOME, agent(id, keys, { publicKey: key.toString(form), displayName: form, updatedAt: iso() }));
    expect(answer).toMatchObject({ merged: 1, refused: [] });
    expect(await stored(id)).toMatchObject({ publicKey: key.toString(form), displayName: form, ...ADMIN });
    expect(await adminOnlyAs(id, keys)).toBe(200);
  }
}, 60_000);

test("the records of a batch beside a refused one are merged", async () => {
  const [admin, plain] = [`fai-batch-admin-${sfx}`, `fai-batch-plain-${sfx}`];
  const [adminKeys, plainKeys] = [nacl.sign.keyPair(), nacl.sign.keyPair()];
  await insert(receiver, "Agent", agent(admin, adminKeys, ADMIN), agent(plain, plainKeys));
  const sent = { displayName: "after", updatedAt: iso() };
  const answer = await batch(HOME, agent(admin, nacl.sign.keyPair(), sent), agent(plain, nacl.sign.keyPair(), sent));
  expect(answer).toMatchObject({ merged: 1, skipped: 1, refused: refusedAs(REASON, admin), indeterminate: [] });
  expect(await stored(admin)).toMatchObject({ displayName: "before", publicKey: b64url(adminKeys.publicKey) });
  const row = (await stored(plain))!;
  expect(row.displayName).toBe("after");
  expect(row.publicKey).not.toBe(b64url(plainKeys.publicKey));
}, 60_000);

test("the home sends a refused record once; its next one is merged when the agent is no administrator any more", async () => {
  const id = `fai-pushed-${sfx}`;
  const [first, second] = [nacl.sign.keyPair(), nacl.sign.keyPair()];
  await insert(home, "Agent", agent(id, first, { updatedAt: iso() }));
  expect(await push()).toEqual({ pushed: 1, skipped: 0 });
  await update(receiver, { id, ...ADMIN });
  expect(await adminOnlyAs(id, first)).toBe(200);

  await update(home, { id, publicKey: b64url(second.publicKey), updatedAt: iso() });
  expect(await push()).toEqual({ pushed: 0, skipped: 1 });
  expect((await stored(id))!.publicKey).toBe(b64url(first.publicKey));
  expect(await push(), "nothing is sent again").toEqual({ pushed: 0, skipped: 0 });

  await update(receiver, { id, role: "agent", admin: false });
  expect(await push(), "the change of the receiver makes the home send nothing").toEqual({ pushed: 0, skipped: 0 });
  await update(home, { id, displayName: "after", updatedAt: iso() });
  expect(await push()).toEqual({ pushed: 1, skipped: 0 });
  expect(await stored(id)).toMatchObject({ displayName: "after", publicKey: b64url(second.publicKey), role: "agent", admin: false });
}, 120_000);

test("a key changed at the home and stored on the receiver signs in there, and the home's next change is merged", async () => {
  const id = `fai-stored-${sfx}`;
  const [first, second] = [nacl.sign.keyPair(), nacl.sign.keyPair()];
  await insert(home, "Agent", agent(id, first, { updatedAt: iso() }));
  expect(await push()).toEqual({ pushed: 1, skipped: 0 });
  await update(receiver, { id, ...ADMIN });

  await rotate(home, id, second);
  await update(home, { id, displayName: "after", updatedAt: iso() });
  expect(await push()).toEqual({ pushed: 0, skipped: 1 });
  expect([await adminOnlyAs(id, first), await adminOnlyAs(id, second)]).toEqual([200, 401]);

  await update(receiver, { id, publicKey: b64url(second.publicKey), updatedAt: iso() });
  expect([await adminOnlyAs(id, first), await adminOnlyAs(id, second)]).toEqual([401, 200]);
  expect(await push(), "the refused record is not sent again").toEqual({ pushed: 0, skipped: 0 });
  await update(home, { id, runtime: "headless", updatedAt: iso() });
  expect(await push()).toEqual({ pushed: 1, skipped: 0 });
  expect(await stored(id)).toMatchObject({ displayName: "after", runtime: "headless", publicKey: b64url(second.publicKey), ...ADMIN });
}, 120_000);

test("a key changed on the receiver stays, and the home's records are merged again once the home has it", async () => {
  const id = `fai-rotated-${sfx}`;
  const [keys, rotated] = [nacl.sign.keyPair(), nacl.sign.keyPair()];
  await insert(receiver, "Agent", agent(id, keys, ADMIN));
  await rotate(receiver, id, rotated);
  expect(await adminOnlyAs(id, rotated)).toBe(200);

  const out = await batch(HOME, agent(id, keys, { displayName: "after", updatedAt: iso() }));
  expect(out.refused).toEqual(refusedAs(REASON, id));
  expect(await stored(id)).toMatchObject({ displayName: "before", publicKey: b64url(rotated.publicKey), originatorInstanceId: HOME });

  expect(await batch(HOME, agent(id, rotated, { displayName: "after", updatedAt: iso() }))).toMatchObject({ merged: 1, refused: [] });
  expect(await stored(id)).toMatchObject({ displayName: "after", publicKey: b64url(rotated.publicKey) });
}, 60_000);
