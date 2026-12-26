/**
 * federation-merge-originator-instance.test.ts — flair#1965.
 *
 * Drives the REAL `FederationSync.post` apply (Peer lookup → batch signature →
 * per-record merge → `table.put`) for EACH synced table and pins that the
 * inbound merge KEEPS THE PUSHED ROW'S `originatorInstanceId` verbatim:
 *   - the value written comes from `record.data` — the merge never re-stamps it
 *     with the RECEIVING instance's id and never replaces it with the relaying
 *     sender's id;
 *   - on an update the merge's LWW choice is the remote value, same as today;
 *   - the receiver's own bookkeeping stamp is the separate `_originatorInstanceId`;
 *   - a record that does not win over the stored row by `updatedAt` leaves it as
 *     it is (flair#3613).
 *
 * Scope note (no authorship claim): this pins PRESERVATION of an authenticated
 * peer's row value. The fixture signs the `instance-origin` row with the
 * RELAYING peer's key, so it does NOT prove the named instance authored the
 * value; proving authorship would need a per-originator signature check, which
 * this test deliberately does not assert.
 *
 * This is the "federation merges keep the pushed row's originating value" leg of
 * #1965. The path applies rows through the RAW table handle (`table.put`), never
 * through a resource's post()/put()/patch(), so it never takes a field from a
 * resource request body — which is why it keeps the remote value without
 * reopening client writability.
 *
 * Runs in test/unit-isolated (own process) so its harper mock never races
 * another file.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import nacl from "tweetnacl";
import { signBody, signBodyFresh } from "../../resources/federation-crypto.js";
import { createFakeReplayNonceTable } from "../helpers/fake-replay-store.ts";
import { installFakeHarperTransaction } from "../helpers/fake-harper-txn.ts";
import { rowStore } from "../helpers/staged-write-double.ts";
import { memoryLockDouble } from "../helpers/memory-lock-double.ts";

const PEER_ID = "inst-remote";
const ORIGIN = "instance-origin";
const LOCAL_ORIGIN = "instance-local";
const OLD = "2026-09-01T00:00:00.000Z";
const NEW = "2026-09-02T00:00:00.000Z";
const LATER = "2026-09-03T00:00:00.000Z";

let peerStore: Map<string, any>;
let syncLogStore: Map<string, any>;
let stores: Record<string, Map<string, any>>;
let loseCommitAck = false;
let pauseRead: Promise<void> | undefined;
let pauseCommit: Promise<void> | undefined;
let signalPause: (() => void) | undefined;
/** How many further staged Memory writes another writer's change follows. */
let changesAfterStage = 0;
let changeStamp: string | undefined;
/** Called after the next table read. Cleared before the call, so the callback can set it again. */
let afterRead: (() => void) | undefined;

function changeRow(name: string, row: any): void {
  if (name !== "Memory" || changesAfterStage === 0) return;
  stores[name].set(row.id, { ...row, content: `concurrent ${changesAfterStage--}`, updatedAt: changeStamp });
}

function emptyGen() {
  async function* gen() {}
  return gen();
}

function table(name: string) {
  const store = { ...memoryLockDouble(), ...rowStore(() => stores[name]) };
  return {
    primaryStore: store,
    get: async (id: string) => {
      if (name === "Memory" && pauseRead) {
        signalPause?.();
        await pauseRead;
      }
      const row = stores[name].get(id) ?? null;
      const change = afterRead;
      afterRead = undefined;
      change?.();
      return row;
    },
    put: async (r: any) => {
      if (name === "Memory") {
        for (const field of ["agentId", "content", "createdAt"]) expect(typeof r[field]).toBe("string");
      }
      // flair#2441: the merge's row write is a write-back inside an owned
      // transaction — stage it so the committed re-read still sees the committed
      // store row (as real Harper does), then commit it when the transaction
      // resolves.
      if (harperTxn.stage(r.id, { table: name, row: r }, store)) {
        changeRow(name, r);
        return r;
      }
      stores[name].set(r.id, JSON.parse(JSON.stringify(r)));
      return r;
    },
    update: async (id: string, patch: Record<string, unknown>) => {
      const row = { ...(stores[name].get(id) ?? {}), ...patch };
      if (harperTxn.stage(id, { table: name, row }, store)) return changeRow(name, row);
      stores[name].set(id, JSON.parse(JSON.stringify(row)));
    },
    search: () => emptyGen(),
  };
}

const harperTxn = installFakeHarperTransaction((id: string, payload: { table: string; row: any }) => {
  stores[payload.table].set(id, JSON.parse(JSON.stringify(payload.row)));
  if (loseCommitAck) throw new Error("commit acknowledgement lost");
  if (pauseCommit) {
    signalPause?.();
    return pauseCommit;
  }
});

mock.module("harper", () => ({
  Resource: class {},
  server: { http: () => {}, getUser: async () => null },
  databases: {
    flair: {
      Peer: {
        get: async (id: string) => peerStore.get(id) ?? null,
        put: async (r: any) => {
          peerStore.set(r.id, r);
          return r;
        },
        search: () => emptyGen(),
      },
      Memory: table("Memory"),
      Soul: table("Soul"),
      Agent: table("Agent"),
      Relationship: table("Relationship"),
      Message: table("Message"),
      SyncLog: {
        put: async (r: any) => {
          syncLogStore.set(r.id, r);
          return r;
        },
      },
      // Signed federation bodies record their nonce here (flair#2061).
      ReplayNonce: createFakeReplayNonceTable(),
      Instance: { search: () => emptyGen() },
    },
  },
}));

let senderSeed!: Uint8Array;
mock.module("../../src/keystore.ts", () => ({
  keystore: { getPrivateKeySeed: () => senderSeed },
  keyPath: () => { throw new Error("round-trip fixture must use the in-memory key"); },
  // flair#2200: the mint path records a seed's owner via these exports.
  recordSeedOwner: () => {},
  readSeedOwnerAt: () => ({ state: "absent" }),
  SEED_OWNER_SUFFIX: ".owner.json",
}));
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const { FederationSync } = await import("../../resources/Federation.ts");

function keypair() {
  const pair = nacl.sign.keyPair();
  return { secretKey: pair.secretKey, publicKey: Buffer.from(pair.publicKey).toString("base64url") };
}

/**
 * A pushed record as src/commands/federation.ts builds it today: the ENVELOPE
 * `originatorInstanceId` is the SENDER's own instance id (used for the
 * per-record signature), while the ROW (`data`) carries whatever
 * `originatorInstanceId` the stored record held — here `ORIGIN`, the value the
 * row CLAIMS. A hub relaying a spoke's row looks exactly like this. NOTE: the
 * signature below is made with the relaying peer's key, so `ORIGIN` is not
 * cryptographically proven here — the test pins PRESERVATION of the pushed row's
 * value, not authorship.
 */
function pushedRecord(
  tableName: string,
  id: string,
  data: Record<string, any>,
  updatedAt: string,
  secretKey: Uint8Array,
) {
  const record: any = { table: tableName, id, data, updatedAt, originatorInstanceId: PEER_ID };
  record.signature = signBody(
    { v: 1, table: tableName, id, data, updatedAt, originatorInstanceId: PEER_ID },
    secretKey,
  );
  return record;
}

async function postSync(body: Record<string, any>, secretKey: Uint8Array) {
  const signed = signBodyFresh(body, secretKey);
  const r: any = new (FederationSync as any)();
  return r.post(signed);
}

const ROWS: Record<string, { data: (origin: string) => Record<string, any>; field: string }> = {
  Memory: {
    field: "content",
    data: (origin) => ({ id: "row-1", agentId: "agent-a", content: "synced body", contentHash: "h1", createdAt: OLD, visibility: "shared", originatorInstanceId: origin }),
  },
  Soul: {
    field: "value",
    data: (origin) => ({ id: "row-1", agentId: "agent-a", key: "identity", value: "synced soul", createdAt: OLD, originatorInstanceId: origin }),
  },
  Agent: {
    field: "name",
    data: (origin) => ({ id: "row-1", name: "Synced Principal", publicKey: "pending", createdAt: OLD, originatorInstanceId: origin }),
  },
  Relationship: {
    field: "object",
    data: (origin) => ({ id: "row-1", agentId: "agent-a", subject: "a", predicate: "manages", object: "b", createdAt: OLD, originatorInstanceId: origin }),
  },
};

beforeEach(() => {
  loseCommitAck = false;
  pauseRead = undefined;
  pauseCommit = undefined;
  signalPause = undefined;
  changesAfterStage = 0;
  changeStamp = undefined;
  afterRead = undefined;
  peerStore = new Map();
  syncLogStore = new Map();
  stores = { Memory: new Map(), Soul: new Map(), Agent: new Map(), Relationship: new Map(), Message: new Map() };
});

describe("flair#1965 — the federated merge preserves an authenticated peer's row value", () => {
  for (const tableName of ["Memory", "Soul", "Agent", "Relationship"]) {
    it(`${tableName}: a NEW inbound row is stored with the pushed ROW's originatorInstanceId (preserved verbatim), not the receiver's or sender's`, async () => {
      const { secretKey, publicKey } = keypair();
      peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
      const data = ROWS[tableName].data(ORIGIN);
      const record = pushedRecord(tableName, data.id, data, NEW, secretKey);
      const res: any = await postSync({ instanceId: PEER_ID, records: [record], lamportClock: 1 }, secretKey);

      expect(res.merged).toBe(1); // control: the record actually merged through the real apply
      const stored = stores[tableName].get(data.id);
      expect(stored.originatorInstanceId).toBe(ORIGIN);
      expect(stored.originatorInstanceId).not.toBe(PEER_ID);
      expect(stored.originatorInstanceId).not.toBe(LOCAL_ORIGIN);
      // the receiver's OWN bookkeeping stamp is the separate underscore field
      expect(stored._originatorInstanceId).toBe(PEER_ID);
    });
  }

  // Agent is covered separately below: an existing Agent row's home changes
  // only through a record from that home (flair#2665).
  for (const tableName of ["Memory", "Soul", "Relationship"]) {
    it(`${tableName}: a NEWER inbound update keeps the REMOTE (pushed-row) value over the local row's`, async () => {
      const { secretKey, publicKey } = keypair();
      peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
      const local = ROWS[tableName].data(LOCAL_ORIGIN);
      stores[tableName].set(local.id, { ...local, updatedAt: OLD });

      const data = ROWS[tableName].data(ORIGIN);
      const record = pushedRecord(tableName, data.id, data, NEW, secretKey);
      const res: any = await postSync({ instanceId: PEER_ID, records: [record], lamportClock: 2 }, secretKey);

      expect(res.merged).toBe(1);
      const stored = stores[tableName].get(data.id);
      expect(stored.originatorInstanceId).toBe(ORIGIN); // the originator's value, selected by the merge's LWW
      expect(stored.originatorInstanceId).not.toBe(LOCAL_ORIGIN); // never the receiver's local stamp
      expect(stored[ROWS[tableName].field]).toBe(data[ROWS[tableName].field]); // control: the merge really applied the remote row
    });
  }

  it("Agent: a NEWER inbound update from the row's stored home keeps the REMOTE (pushed-row) value", async () => {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
    const local = ROWS.Agent.data(PEER_ID);
    stores.Agent.set(local.id, { ...local, name: "Local Principal", updatedAt: OLD });

    const data = ROWS.Agent.data(ORIGIN);
    const res: any = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Agent", data.id, data, NEW, secretKey)], lamportClock: 2 }, secretKey);

    expect(res.merged).toBe(1);
    const stored = stores.Agent.get(data.id);
    expect(stored.originatorInstanceId).toBe(ORIGIN);
    expect(stored.originatorInstanceId).not.toBe(LOCAL_ORIGIN);
    expect(stored.name).toBe(data.name);
  });

  it("Agent: a NEWER inbound update from a peer that is not the row's stored home is refused and the stored row is kept", async () => {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
    const local: Record<string, any> = { ...ROWS.Agent.data(LOCAL_ORIGIN), name: "Local Principal", updatedAt: OLD };
    stores.Agent.set(local.id, local);

    const data = ROWS.Agent.data(ORIGIN);
    const res: any = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Agent", data.id, data, NEW, secretKey)], lamportClock: 2 }, secretKey);

    expect(res.merged).toBe(0);
    expect(res.refused).toEqual([{ table: "Agent", id: data.id, reason: "agent_identity_not_from_home" }]);
    expect(stores.Agent.get(data.id)).toEqual(local);
  });
});

describe("flair#3613 — a record that does not win over the stored row by updatedAt leaves it as it is", () => {
  const STAMPS = { _originatorInstanceId: "inst-first", _syncedFrom: "inst-first", _syncedAt: OLD };
  const TABLES: Record<string, { data: () => Record<string, any>; field: string }> = {
    ...Object.fromEntries(Object.entries(ROWS).map(([name, { data, field }]) => [name, { data: () => data(LOCAL_ORIGIN), field }])),
    Message: { field: "body", data: () => ({ id: "row-1", from: "agent-a", to: "agent-b", threadId: "t", seq: 1, body: "synced", state: "delivered", createdAt: OLD }) },
  };

  /** Offer one record as the paired peer. */
  async function offer(tableName: string, data: Record<string, any>, at: string): Promise<any> {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "spoke", status: "paired" });
    return postSync({ instanceId: PEER_ID, records: [pushedRecord(tableName, data.id, data, at, secretKey)], lamportClock: 1 }, secretKey);
  }

  for (const [tableName, { data, field }] of Object.entries(TABLES)) {
    const sent = { ...data(), [field]: "sent", ...(tableName === "Memory" ? { contentHash: "h2" } : {}) };

    for (const [label, at] of [["equal", NEW], ["older", OLD]] as const) {
      for (const [origin, stamps] of [["written here", {}], ["from another peer", STAMPS]] as const) {
        it(`${tableName}: an ${label} record is answered as merged and leaves a row ${origin} as it is`, async () => {
          const row: Record<string, any> = { ...data(), updatedAt: NEW, ...stamps };
          stores[tableName].set(row.id, row);
          const before = structuredClone(row);
          expect(await offer(tableName, sent, at)).toMatchObject({ merged: 1, skipped: 0, refused: [], indeterminate: [] });
          expect(stores[tableName].get(row.id)).toBe(row); // a write stores another object
          expect(row).toEqual(before);
        });
      }
    }

    it(`${tableName}: a record that wins is stored with the receiver's stamps for the sending peer`, async () => {
      stores[tableName].set("row-1", { ...data(), updatedAt: NEW, ...STAMPS });
      const before = Date.now();
      expect(await offer(tableName, sent, LATER)).toMatchObject({ merged: 1, refused: [] });
      const after = Date.now();
      const stored = stores[tableName].get("row-1");
      expect(stored).toMatchObject({ [field]: "sent", updatedAt: LATER, _originatorInstanceId: PEER_ID, _syncedFrom: PEER_ID });
      expect(Date.parse(stored._syncedAt)).toBeGreaterThanOrEqual(before); // NaN, for a missing stamp, fails
      expect(Date.parse(stored._syncedAt)).toBeLessThanOrEqual(after);
    });
  }

  it("the sync log and the peer row count it as a merged record", async () => {
    stores.Soul.set("row-1", { ...TABLES.Soul.data(), updatedAt: NEW });
    await offer("Soul", TABLES.Soul.data(), NEW);
    expect([...syncLogStore.values()]).toMatchObject([{ recordCount: 1, skippedCount: 0, status: "success" }]);
    expect(typeof peerStore.get(PEER_ID).lastMergeAt).toBe("string");
  });

  const admin = { role: "admin", publicKey: keypair().publicKey, originatorInstanceId: PEER_ID };
  for (const [change, stored, sent, reason] of [
    ["another status", {}, { status: "deactivated" }, "agent_status_not_federated"],
    ["a key for a pending agent", {}, { publicKey: "another key" }, "agent_pending_key_not_federated"],
    ["another home", {}, { originatorInstanceId: ORIGIN }, "agent_identity_not_from_home"],
    ["a stored kind that may not act", { kind: "surface" }, {}, "invalid_agent_kind"],
    ["another key for an administrator, from its home", admin, { ...admin, publicKey: keypair().publicKey }, "agent_admin_identity_not_federated"],
    ["another home for an administrator, from its home", admin, { ...admin, originatorInstanceId: ORIGIN }, "agent_admin_identity_not_federated"],
  ] as const) {
    it(`Agent: ${change} is refused by its own reason, also in an equal or older record`, async () => {
      const row: Record<string, any> = { ...TABLES.Agent.data(), updatedAt: NEW, ...stored };
      stores.Agent.set(row.id, row);
      for (const at of [NEW, OLD]) {
        expect(await offer("Agent", { ...TABLES.Agent.data(), ...sent }, at)).toMatchObject({ merged: 0, refused: [{ table: "Agent", id: row.id, reason }] });
        expect(stores.Agent.get(row.id)).toBe(row);
      }
    });
  }

  // The row read in the write's transaction decides, not the one read before it.
  it("a row that is removed after the first read is not answered as merged", async () => {
    stores.Soul.set("row-1", { ...TABLES.Soul.data(), updatedAt: LATER });
    afterRead = () => stores.Soul.delete("row-1");
    expect(await offer("Soul", TABLES.Soul.data(), NEW)).toMatchObject({ merged: 0, refused: [{ table: "Soul", id: "row-1", reason: "merge_target_changed" }] });
    expect(stores.Soul.size).toBe(0);
  });

  // A change of the stored row is a conflict, also for a record that does not
  // win: the merge reconsiders the record once if time remains.
  for (const [change, fields, reason] of [
    ["has the record's content hash", { contentHash: "h2" }, "no_op_same_hash"],
    ["is a skill", { tags: ["skill"] }, "skill_not_federated"],
  ] as const) {
    it(`Memory: a row that ${change} after the first read gives that answer`, async () => {
      stores.Memory.set("row-1", { ...TABLES.Memory.data(), updatedAt: NEW });
      const changed = { ...TABLES.Memory.data(), updatedAt: NEW, ...fields };
      afterRead = () => stores.Memory.set("row-1", changed);
      expect(await offer("Memory", { ...TABLES.Memory.data(), contentHash: "h2" }, OLD)).toMatchObject({ merged: 0, refused: [{ table: "Memory", id: "row-1", reason }] });
      expect(stores.Memory.get("row-1")).toBe(changed);
    });
  }

  it("a row that changes again while the record is judged once more is not answered as merged", async () => {
    const row = (value: string, updatedAt: string) => ({ ...TABLES.Soul.data(), value, updatedAt });
    stores.Soul.set("row-1", row("first", LATER));
    const last = row("third", LATER);
    // The reads: before the write, in its transaction, and both once more.
    afterRead = () => {
      stores.Soul.set("row-1", row("second", OLD));
      afterRead = () => { afterRead = () => stores.Soul.set("row-1", last); };
    };
    expect(await offer("Soul", row("sent", NEW), NEW)).toMatchObject({ merged: 0, refused: [{ table: "Soul", id: "row-1", reason: "merge_target_changed" }] });
    expect(stores.Soul.get("row-1")).toBe(last);
  });

  it("a row that stays the same is read twice and not judged once more", async () => {
    const row = { ...TABLES.Soul.data(), updatedAt: NEW };
    stores.Soul.set("row-1", row);
    const same = structuredClone(row);
    let reads = 0;
    afterRead = function count() {
      reads++;
      stores.Soul.set("row-1", same);
      afterRead = count;
    };
    expect(await offer("Soul", { ...row, value: "sent" }, OLD)).toMatchObject({ merged: 1, refused: [] });
    expect(reads).toBe(2);
    expect(stores.Soul.get("row-1")).toBe(same);
  });

  it("Agent: a status refusal on the transaction's row comes before the conflict", async () => {
    const active = { ...TABLES.Agent.data(), updatedAt: NEW, status: "active" };
    stores.Agent.set("row-1", active);
    afterRead = () => {
      stores.Agent.set("row-1", { ...active, status: "deactivated" });
      afterRead = () => stores.Agent.set("row-1", active);
    };
    expect(await offer("Agent", { ...active, updatedAt: OLD }, OLD)).toMatchObject({ merged: 0, refused: [{ table: "Agent", id: "row-1", reason: "agent_status_not_federated" }] });
    expect(stores.Agent.get("row-1")).toBe(active);
  });

  it("updatedAt is compared as text: with milliseconds it sorts before the same second without them", async () => {
    const row = { ...TABLES.Soul.data(), updatedAt: NEW.replace(".000Z", "Z") };
    const at = NEW.replace(".000Z", ".900Z");
    stores.Soul.set("row-1", row);
    expect(await offer("Soul", { ...row, updatedAt: at, value: "sent" }, at)).toMatchObject({ merged: 1, refused: [] });
    expect(stores.Soul.get("row-1")).toBe(row);
  });

  it("a row that is older than the record after the first read takes the record", async () => {
    stores.Soul.set("row-1", { ...TABLES.Soul.data(), updatedAt: LATER });
    afterRead = () => stores.Soul.set("row-1", { ...TABLES.Soul.data(), value: "replaced", updatedAt: OLD });
    expect(await offer("Soul", { ...TABLES.Soul.data(), value: "sent" }, NEW)).toMatchObject({ merged: 1, refused: [] });
    expect(stores.Soul.get("row-1")).toMatchObject({ value: "sent", updatedAt: NEW, _syncedFrom: PEER_ID });
  });

  it("Memory: an older ephemeral record does not change the durability used by the merged-row visibility check", async () => {
    const row = { ...TABLES.Memory.data(), durability: "persistent", updatedAt: NEW };
    stores.Memory.set("row-1", row);
    const { visibility, ...sent } = { ...TABLES.Memory.data(), durability: "ephemeral", contentHash: "h2" } as Record<string, any>;
    // With the stored `shared` visibility such a record is refused when it wins.
    expect(await offer("Memory", sent, LATER)).toMatchObject({ merged: 0, skippedReasons: { ephemeral_shared_not_federated: 1 } });
    expect(await offer("Memory", sent, OLD)).toMatchObject({ merged: 1, refused: [] });
    expect(stores.Memory.get("row-1")).toBe(row);
  });

  it("a stored row without updatedAt takes the record", async () => {
    stores.Soul.set("row-1", TABLES.Soul.data());
    expect(await offer("Soul", { ...TABLES.Soul.data(), value: "sent" }, OLD)).toMatchObject({ merged: 1, refused: [] });
    expect(stores.Soul.get("row-1")).toMatchObject({ value: "sent", updatedAt: OLD, _syncedFrom: PEER_ID });
  });
});

describe("FederationSync ephemeral expiry", () => {
  it("stores receiver-clock expiry with a backdated incoming createdAt", async () => {
    const prior = process.env.FLAIR_EPHEMERAL_TTL_HOURS;
    process.env.FLAIR_EPHEMERAL_TTL_HOURS = "6";
    try {
      const { secretKey, publicKey } = keypair();
      peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "spoke", status: "paired" });
      const data = { id: "expiry-row", agentId: "agent-a", content: "received note", durability: "ephemeral", visibility: "private", createdAt: OLD, updatedAt: NEW };
      stores.Memory.set(data.id, { ...data, updatedAt: OLD, expiresAt: OLD });
      const before = Date.now();
      const res: any = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Memory", data.id, data, NEW, secretKey)], lamportClock: 1 }, secretKey);
      expect(res.merged).toBe(1);
      const stored = stores.Memory.get(data.id);
      expect(stored.createdAt).toBe(OLD);
      expect(Date.parse(stored.expiresAt)).toBeGreaterThanOrEqual(before + 6 * 3600000);
      expect(Date.parse(stored.expiresAt)).toBeLessThanOrEqual(Date.now() + 6 * 3600000);
    } finally {
      if (prior === undefined) delete process.env.FLAIR_EPHEMERAL_TTL_HOURS;
      else process.env.FLAIR_EPHEMERAL_TTL_HOURS = prior;
    }
  });
});

it("a lost commit acknowledgement returns unknown without refusing the committed row", async () => {
  const { secretKey, publicKey } = keypair();
  peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
  const data = ROWS.Memory.data(ORIGIN);
  const record = pushedRecord("Memory", data.id, data, NEW, secretKey);
  loseCommitAck = true;
  const response = await postSync({ instanceId: PEER_ID, records: [record], lamportClock: 1 }, secretKey);
  expect(response.merged).toBe(0);
  expect(response.refused).toEqual([]);
  expect(response.indeterminate).toEqual([{ table: "Memory", id: data.id }]);
  expect(response.merged + response.refused.length + response.indeterminate.length).toBe(response.total);
  expect(stores.Memory.get(data.id)?.content).toBe(data.content);
});

for (const stage of ["initial read", "commit outcome"]) {
  it(`${stage} pending past the deadline is indeterminate`, async () => {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
    const data = ROWS.Memory.data(ORIGIN);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const paused = new Promise<void>((resolve) => { signalPause = resolve; });
    if (stage === "initial read") pauseRead = held;
    else pauseCommit = held;
    const pending = postSync({ instanceId: PEER_ID, records: [pushedRecord("Memory", data.id, data, NEW, secretKey)] }, secretKey);
    try {
      await paused;
      const response = await pending;
      expect(response.refused).toEqual([]);
      expect(response.indeterminate).toEqual([{ table: "Memory", id: data.id }]);
      expect(response.merged).toBe(0);
      expect(response.merged + response.refused.length + response.indeterminate.length).toBe(response.total);
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stores.Memory.get(data.id)?.content).toBe(data.content);
      expect(response.merged).toBe(0);
      expect(response.refused).toEqual([]);
    } finally {
      release();
    }
  }, 15_000);
}

it("a row that changes in both decisions refuses the key as merge_target_changed and keeps the other write", async () => {
  const { secretKey, publicKey } = keypair();
  peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
  const data = ROWS.Memory.data(ORIGIN);
  changesAfterStage = 3;
  const response = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Memory", data.id, data, NEW, secretKey)] }, secretKey);
  expect(response.merged).toBe(0);
  expect(response.refused).toEqual([{ table: "Memory", id: data.id, reason: "merge_target_changed" }]);
  expect(response.indeterminate).toEqual([]);
  expect(response.skippedReasons).toEqual({ merge_target_changed: 1 });
  expect(response.merged + response.refused.length + response.indeterminate.length).toBe(response.total);
  // Each staged merge was discarded with its aborted transaction: the row the
  // other writer committed stays. There is one further decision, not more.
  expect(stores.Memory.get(data.id)?.content).toBe("concurrent 2");
  expect(changesAfterStage).toBe(1);
});

for (const [stamp, kept, content] of [
  [OLD, "is stored when it is the later one", "pushed"],
  [LATER, "loses when it is the older one", "concurrent 1"],
] as const) {
  it(`after one change of the stored row the record is decided once more, and ${kept}`, async () => {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
    const data: Record<string, any> = { ...ROWS.Memory.data(ORIGIN), content: "pushed" };
    changesAfterStage = 1;
    changeStamp = stamp;
    const response = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Memory", data.id, data, NEW, secretKey)] }, secretKey);
    expect(response.refused.filter((r: any) => r.reason === "merge_target_changed")).toEqual([]);
    expect(response.indeterminate).toEqual([]);
    expect(stores.Memory.get(data.id)?.content).toBe(content);
  });
}

it("a committed Memory remains merged when its post-commit note throws", async () => {
  const { _resetGuardForTests, _setGuardModelIdForTests, isEmbeddingSpaceUniform, recomputeLatch } = await import("../../resources/embedding-space-guard.ts");
  const { secretKey, publicKey } = keypair();
  peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
  const data: Record<string, any> = { ...ROWS.Memory.data(ORIGIN), embeddingModel: "foreign:model" };
  _resetGuardForTests();
  expect(await recomputeLatch()).toBe(true);
  let noteCalled = false;
  _setGuardModelIdForTests(() => { noteCalled = true; throw new Error("model lookup failed"); });
  try {
    const response = await postSync({ instanceId: PEER_ID, records: [pushedRecord("Memory", data.id, data, NEW, secretKey)] }, secretKey);
    expect(noteCalled).toBe(true);
    expect(stores.Memory.get(data.id)?.content).toBe(data.content);
    expect(response.merged).toBe(1);
    expect(response.refused).toEqual([]);
    expect(response.indeterminate).toEqual([]);
    expect(response.merged + response.refused.length + response.indeterminate.length).toBe(response.total);
    // The verdict read also consults the configured model: answer it now, so the
    // assertion reads the guard state the failed note left, not the lookup failure.
    _setGuardModelIdForTests(() => "gguf:nomic-embed-text-v1.5-Q4_K_M+searchprefix");
    expect(await isEmbeddingSpaceUniform()).toBe(false);
  } finally {
    _resetGuardForTests();
  }
});

for (const field of ["table", "id"] as const) {
  it(`an empty ${field} returns invalid_sync_batch_key before merging`, async () => {
    const { secretKey, publicKey } = keypair();
    peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
    const data = ROWS.Memory.data(ORIGIN);
    const valid = pushedRecord("Memory", data.id, data, NEW, secretKey);
    const invalid = { table: "Memory", id: "invalid", data: { ...data, id: "invalid" }, updatedAt: NEW };
    invalid[field] = "";
    if (field === "id") invalid.data.id = "";
    const response = await postSync({ instanceId: PEER_ID, records: [valid, invalid] }, secretKey);
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_sync_batch_key" });
    expect(stores.Memory.size).toBe(0);
    expect(syncLogStore.size).toBe(0);
  });
}

it("normalizes an empty embedding in the Memory federation merge", async () => {
  const { secretKey, publicKey } = keypair();
  peerStore.set(PEER_ID, { id: PEER_ID, publicKey, createdAt: OLD, role: "hub", status: "connected" });
  const data: Record<string, any> = { ...ROWS.Memory.data(ORIGIN), embedding: [] };
  const record = pushedRecord("Memory", data.id, data, NEW, secretKey);
  const result: any = await postSync({ instanceId: PEER_ID, records: [record], lamportClock: 1 }, secretKey);
  expect(result.merged).toBe(1);
  expect(stores.Memory.get(data.id).embedding).toBeNull();
});
