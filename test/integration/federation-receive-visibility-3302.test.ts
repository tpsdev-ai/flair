/**
 * federation-receive-visibility-3302.test.ts — flair#3302 slice 3 (real Harper).
 *
 * A paired peer pushes Memory records to POST /FederationSync. A record that
 * creates a row stores its explicit private/shared visibility, else the
 * durability default. An update of an existing row keeps the stored visibility
 * when the record carries none. A record with an invalid explicit visibility,
 * or an ephemeral record carrying shared, is skipped by name.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { signBodyFresh } from "../../resources/federation-crypto.js";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}
function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

const sfx = Date.now().toString(36);
const owner = mkAgent(`frv-owner-${sfx}`);
const other = mkAgent(`frv-other-${sfx}`);
const PEER = `frv-peer-${sfx}`;
const peerKeys = nacl.sign.keyPair();
const now = () => new Date().toISOString();

let harper: HarperInstance;

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    expect(["127.0.0.1", "localhost"], url).toContain(u.hostname);
    expect(["9925", "9926"], `${url} must be this test's own Harper`).not.toContain(u.port);
  }
}

const basicAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return text.length > 0 ? JSON.parse(text) : undefined;
}

async function readRow(id: string): Promise<any> {
  const rows = await ops({ operation: "search_by_hash", database: "flair", table: "Memory", hash_values: [id], get_attributes: ["*"] });
  return Array.isArray(rows) ? (rows[0] ?? null) : null;
}

function record(id: string, data: Record<string, unknown>, updatedAt = now()): { table: string; id: string; updatedAt: string; data: Record<string, unknown> } {
  return { table: "Memory", id, updatedAt, data: { id, agentId: owner.id, createdAt: now(), ...data, updatedAt } };
}

/** One signed FederationSync push from PEER. */
async function push(records: Record<string, unknown>[]): Promise<{ status: number; body: any }> {
  const signed = signBodyFresh({ instanceId: PEER, records, lamportClock: Date.now() }, peerKeys.secretKey);
  const res = await fetch(`${harper.httpURL}/FederationSync`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signed),
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, body: await res.json() };
}

async function signedGet(agent: TestAgent, id: string): Promise<number> {
  const path = `/Memory/${encodeURIComponent(id)}`;
  const res = await fetch(`${harper.httpURL}${path}`, {
    headers: { Authorization: ed25519Header(agent, "GET", path) },
    signal: AbortSignal.timeout(20_000),
  });
  return res.status;
}

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  const at = now();
  for (const ag of [owner, other]) {
    await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: ag.id, name: ag.id, role: "agent", publicKey: ag.publicKey, createdAt: at }],
    });
  }
  await ops({
    operation: "insert", database: "flair", table: "Peer",
    records: [{ id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: at }],
  });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("flair#3302 slice 3 — a received Memory record's visibility", () => {
  it("a create stores the record's valid visibility, else the durability default", async () => {
    const persistent = `frv-persist-${sfx}`;
    const standard = `frv-standard-${sfx}`;
    const shared = record(persistent, { content: "persistent row", contentHash: "h-persist", durability: "persistent" });
    const privateRecord = record(standard, { content: "standard row", contentHash: "h-standard", durability: "standard" });

    const { status, body } = await push([shared, privateRecord]);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(2);

    expect((await readRow(persistent))?.visibility, "a persistent create did not store shared").toBe("shared");
    expect((await readRow(standard))?.visibility, "a standard create did not store private").toBe("private");

    // The stored visibility is the one the read scope applies: another signed
    // agent sees the shared row and the by-id read withholds the private one.
    expect(await signedGet(other, persistent), "another agent's GET of the shared row").toBe(200);
    expect(await signedGet(other, standard), "another agent's GET of the private row").toBe(404);
  }, 60_000);

  it("an update keeps the stored visibility, including an absent one", async () => {
    const absent = `frv-upd-absent-${sfx}`;
    const kept = `frv-upd-private-${sfx}`;
    await ops({
      operation: "insert", database: "flair", table: "Memory",
      records: [
        { id: absent, agentId: owner.id, content: "original absent", contentHash: "h-absent", durability: "persistent", createdAt: now() },
        { id: kept, agentId: owner.id, content: "original private", contentHash: "h-kept", durability: "persistent", visibility: "private", createdAt: now() },
      ],
    });

    const later = new Date(Date.now() + 1000).toISOString();
    const { status, body } = await push([
      record(absent, { content: "updated absent", contentHash: "h-absent-2", durability: "persistent" }, later),
      record(kept, { content: "updated private", contentHash: "h-kept-2", durability: "persistent" }, later),
    ]);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(2);

    const absentRow = await readRow(absent);
    expect(absentRow?.content, "the update did not land").toBe("updated absent");
    expect(absentRow?.visibility, "an update added a visibility the row did not store").toBeUndefined();
    expect(Object.hasOwn(absentRow ?? {}, "visibility"), "the stored row gained a visibility field").toBe(false);

    const keptRow = await readRow(kept);
    expect(keptRow?.content, "the update did not land").toBe("updated private");
    expect(keptRow?.visibility, "an update changed the stored private visibility").toBe("private");
  }, 60_000);

  it("a re-sync at equal updatedAt does not rewrite the stamped row", async () => {
    const id = `frv-resync-${sfx}`;
    const at = now();
    const data = { content: "resync row", contentHash: "h-resync", durability: "persistent" };
    const original = record(id, data, at);

    const first = await push([original]);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((await readRow(id))?.visibility, "the create did not stamp shared").toBe("shared");

    // The sender's own copy still carries no visibility; the stamped value is
    // the receiver's row only, so the next push at the same updatedAt is a
    // no-op rather than a re-write.
    expect(Object.hasOwn(original.data, "visibility"), "the sender's record was mutated").toBe(false);
    const second = await push([original]);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.merged, JSON.stringify(second.body)).toBe(0);
    expect(second.body.skippedReasons, JSON.stringify(second.body)).toEqual({ no_op_same_hash: 1 });
    expect((await readRow(id))?.visibility, "the re-sync changed the stored row").toBe("shared");
  }, 60_000);

  it("refuses an invalid explicit visibility and an ephemeral record carrying shared", async () => {
    const invalid = `frv-invalid-${sfx}`;
    const ephemeral = `frv-ephemeral-${sfx}`;
    const bad = record(invalid, { content: "bad visibility", contentHash: "h-bad", durability: "standard", visibility: "prvate" });
    const ephShared = record(ephemeral, { content: "ephemeral shared", contentHash: "h-eph", durability: "ephemeral", visibility: "shared" });

    const { status, body } = await push([bad, ephShared]);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(0);
    expect(body.skippedReasons, JSON.stringify(body)).toEqual({ invalid_visibility: 1, ephemeral_shared_not_federated: 1 });
    expect(await readRow(invalid), "the invalid-visibility record created a row").toBeNull();
    expect(await readRow(ephemeral), "the ephemeral+shared record created a row").toBeNull();
  }, 60_000);

  it("a relayed record keeps its explicit visibility rather than re-deriving it", async () => {
    // A hub relays the stamped row as data it already holds. A second Harper
    // and the CLI push loop are not reachable in this harness, so this is the
    // nearest observable: the relayed record carries an explicit visibility
    // that differs from its durability default, and the receive create keeps
    // the explicit value instead of deriving a new one.
    const relayed = `frv-relay-${sfx}`;
    const payload = record(relayed, { content: "relayed row", contentHash: "h-relay", durability: "standard", visibility: "shared" });
    const { status, body } = await push([payload]);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(1);
    expect((await readRow(relayed))?.visibility, "the relayed explicit visibility was re-derived").toBe("shared");
    expect(payload.data.visibility, "the relayed record was mutated").toBe("shared");
  }, 60_000);
});
