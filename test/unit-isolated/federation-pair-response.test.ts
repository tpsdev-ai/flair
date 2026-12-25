/**
 * federation-pair-response.test.ts — flair#822
 *
 * Flint: pair already returns `instance.{id,publicKey}` when the hub has
 * an Instance row. `instance: null` means no FederationInstance (#839).
 * This file guards that existing response shape so #822 stays a spoke
 * fail-closed chip, not a hub-row provision.
 */
import { describe, it, expect, mock, beforeEach, spyOn } from "bun:test";
import nacl from "tweetnacl";
import { signBodyFresh } from "../../resources/federation-crypto.ts";
import { createFakeReplayNonceTable } from "../helpers/fake-replay-store.ts";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";

const HUB_ID = "flair_hubpair822";
const HUB_KEY = Buffer.from("hub-public-key-32-bytes-pad!!!!").toString("base64url");

let instanceRows: Record<string, unknown>[] = [
  {
    id: HUB_ID,
    publicKey: HUB_KEY,
    role: "hub",
    status: "active",
  },
];
const peers = new Map<string, Record<string, unknown>>();
const tokens = new Map<string, Record<string, unknown>>();

// Harper's transaction(), with a commit boundary: while a callback runs, Peer and
// PairingToken writes are STAGED and land only when it resolves; a throw discards
// them. Reads return committed rows. A first-time pair confirms against committed
// state that its Peer row is still absent before it commits (flair#2512), so a
// fake whose writes land immediately would show the request its own staged row.
// The replay-nonce fake writes through its own put, unstaged: a signed request's
// nonce is recorded even on refusal.
type Staged = { tokens: Map<string, Record<string, unknown>>; peers: Map<string, Record<string, unknown>> };
let staged: Staged | null = null;
(globalThis as any).transaction = async (_ctx: unknown, cb: (ctx: any) => any) => {
  const mine: Staged = { tokens: new Map(), peers: new Map() };
  const prev = staged;
  staged = mine;
  try {
    const out = await cb({});
    for (const [id, row] of mine.tokens) tokens.set(id, { ...row });
    for (const [id, row] of mine.peers) peers.set(id, { ...row });
    return out;
  } finally {
    staged = prev;
  }
};

function asyncRows<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

const databasesMock = {
  flair: {
    Instance: {
      search: () => asyncRows(instanceRows),
    },
    Peer: {
      get: async (id: string) => peers.get(id) ?? null,
      put: async (row: Record<string, unknown>) => {
        if (staged) { staged.peers.set(String(row.id), { ...row }); return row; }
        peers.set(String(row.id), { ...row });
        return row;
      },
    },
    PairingToken: {
      get: async (id: string) => tokens.get(id) ?? null,
      put: async (row: Record<string, unknown>) => {
        if (staged) { staged.tokens.set(String(row.id), { ...row }); return row; }
        tokens.set(String(row.id), { ...row });
        return row;
      },
      // The per-token lock (resources/key-lock.ts) the pairing claim runs
      // under (flair#2333); a real Harper table exposes it as `primaryStore`.
      primaryStore: {
        tryLock: () => true,
        unlock: () => {},
        resetReadTxn: () => {},
      },
    },
    // Signed federation bodies record their nonce here (flair#2061).
    ReplayNonce: createFakeReplayNonceTable(),
  },
};

mock.module("harper", () => ({
  databases: databasesMock,
  Resource: class {},
  server: {
    getUser: async () => null,
    operation: async () => ({}),
    http: () => {},
  },
}));

const { FederationPair, FederationSync } = await import("../../resources/Federation.ts");

function spokeSignedBody(
  pairingToken: string,
  opts: { instanceId?: string; keyPair?: nacl.SignKeyPair } = {},
) {
  const kp = opts.keyPair ?? nacl.sign.keyPair();
  const publicKey = Buffer.from(kp.publicKey).toString("base64url");
  return signBodyFresh(
    {
      instanceId: opts.instanceId ?? `flair_spoke_${Buffer.from(nacl.randomBytes(4)).toString("hex")}`,
      publicKey,
      role: "spoke",
      pairingToken,
    },
    kp.secretKey,
  );
}

function makePair() {
  const pair: any = new (FederationPair as any)();
  pair.getContext = () => ({ request: {} });
  return pair;
}

async function readBody(result: unknown): Promise<any> {
  if (result instanceof Response) return result.json();
  return result;
}

beforeEach(() => {
  instanceRows = [
    {
      id: HUB_ID,
      publicKey: HUB_KEY,
      role: "hub",
      status: "active",
    },
  ];
  peers.clear();
  tokens.clear();
});

describe("FederationPair.post — existing instance.{id,publicKey} shape (flair#213 / #822)", () => {
  it("includes instance {id, publicKey} when the hub has an Instance row", async () => {
    const token = "pair-token-complete-identity";
    tokens.set(token, {
      id: token,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const body = spokeSignedBody(token);
    const result = await makePair().post(body);
    expect(result).not.toBeInstanceOf(Response);
    const json = await readBody(result);
    expect(json.paired).toBe(true);
    expect(json.instance).toEqual({
      id: HUB_ID,
      publicKey: HUB_KEY,
      role: "hub",
    });
    expect(json.instance.publicKey).not.toBe("");
  });

  it("returns instance:null when the hub has no FederationInstance — does not invent a key (#839)", async () => {
    instanceRows = [];
    const token = "pair-token-no-hub-instance";
    tokens.set(token, {
      id: token,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const result = await makePair().post(spokeSignedBody(token));
    expect(result).not.toBeInstanceOf(Response);
    const json = await readBody(result);
    expect(json.paired).toBe(true);
    expect(json.instance).toBeNull();
  });
});

describe("FederationPair.post — several Instance rows refuse BEFORE the token, the peer read and every peer write (flair#1883 round 3)", () => {
  const ROW_A = { id: "flair_pair_row_a", publicKey: "key-a", role: "spoke", status: "active" };
  const ROW_B = { id: "flair_pair_row_b", publicKey: "key-b", role: "hub", status: "active" };

  // Both table orders: the defect was that the response depended on which row the
  // search yielded first, so the same two rows are fed both ways.
  for (const [label, order] of [
    ["row A first", [ROW_A, ROW_B]],
    ["row B first", [ROW_B, ROW_A]],
  ] as const) {
    it(`${label}: answers 409 with the prune and NO row, logs both rows, consumes NO token and writes NO peer`, async () => {
      instanceRows = [...order];
      const token = `pair-token-multiple-${label.replace(/ /g, "-")}`;
      tokens.set(token, { id: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });

      const errs: string[] = [];
      const logged = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errs.push(args.map((a) => String(a)).join(" "));
      });
      let result: unknown;
      try {
        result = await makePair().post(spokeSignedBody(token));
      } finally {
        logged.mockRestore();
      }

      expect(result).toBeInstanceOf(Response);
      const res = result as Response;
      expect(res.status).toBe(409);
      const text = await res.text();
      const json = JSON.parse(text);
      expect(json.error).toBe("multiple_instance_rows");
      expect(json.detail).toContain("flair federation instance prune");
      expect(json.detail).toContain("--apply");
      // The route is public and this refusal runs before the token or key check,
      // so the answer names no row: exactly two keys, and no id or key anywhere.
      expect(Object.keys(json).sort()).toEqual(["detail", "error"]);
      for (const row of order) {
        expect(text).not.toContain(row.id);
        expect(text).not.toContain(row.publicKey);
      }
      // The hub's operator still gets every row, in the hub's own log.
      const log = errs.join("\n");
      expect(log).toContain(ROW_A.id);
      expect(log).toContain(ROW_B.id);

      // The check ran FIRST: the one-time token is unconsumed and retryable while valid...
      expect(tokens.get(token)?.consumedBy).toBeUndefined();
      expect(tokens.get(token)?.consumedAt).toBeUndefined();
      // ...and no peer was recorded from a pairing that did not happen.
      expect(peers.size).toBe(0);
    });
  }

  it("refuses a RE-PAIR the same way, leaving the existing peer row untouched", async () => {
    // An otherwise valid, non-revoked re-pair needs no token and updates the Peer row.
    // — so the refusal has to come before that write too.
    instanceRows = [ROW_A, ROW_B];
    const instanceId = "flair_spoke_already_paired";
    const kp = nacl.sign.keyPair();
    const publicKey = Buffer.from(kp.publicKey).toString("base64url");
    const before = {
      id: instanceId,
      publicKey,
      role: "spoke",
      endpoint: "http://spoke.example:9926",
      status: "paired",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    peers.set(instanceId, { ...before });

    const result = await makePair().post(
      spokeSignedBody("unused-for-a-repair", { instanceId, keyPair: kp }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(409);
    expect(peers.get(instanceId)).toEqual(before);
  });

  it("still pairs normally with exactly one row — the refusal is about several", async () => {
    const token = "pair-token-one-row";
    tokens.set(token, { id: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const json = await readBody(await makePair().post(spokeSignedBody(token)));
    expect(json.paired).toBe(true);
    expect(json.instance).toEqual({ id: HUB_ID, publicKey: HUB_KEY, role: "hub" });
    // The happy path still consumes the token — proof the refusal above is the
    // thing that skips it, not a change to pairing itself.
    expect(tokens.get(token)?.consumedBy).toBeTruthy();
  });

  it("answers 5xx for a table serving an unnameable row — consumes NO token and writes NO peer", async () => {
    // flair#1883 round 4: a malformed row is not a missing row. The reader used to
    // SKIP an entry without a usable id, so a table of [{}] (or a good row beside
    // it) read as "the rows I could name" and this endpoint could answer a peer
    // with an identity it never read — or pair against none at all.
    instanceRows = [{}, { id: "flair_good", role: "hub" }];
    const token = "pair-token-unnameable-row";
    tokens.set(token, { id: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });

    const result = await makePair().post(spokeSignedBody(token));

    expect(result).toBeInstanceOf(Response);
    const res = result as Response;
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.status).toBeLessThan(600);
    const json = await res.json();
    expect(json.error).toBe("instance_identity_unreadable");
    // The pairing did not happen: the one-time token is unused and no peer was
    // recorded.
    expect(tokens.get(token)?.consumedBy).toBeUndefined();
    expect(peers.size).toBe(0);
  });
});

describe("a request whose instanceId is this instance's own id", () => {
  const ROW_A = { id: "flair_own_row_a", publicKey: "key-a", role: "hub", status: "active" };
  const ROW_B = { id: "flair_own_row_b", publicKey: "key-b", role: "hub", status: "active" };
  const kp = nacl.sign.keyPair();
  const peer = (id: string) => ({ id, publicKey: Buffer.from(kp.publicKey).toString("base64url"), role: "hub", status: "paired" });

  /** A signed batch of a stored peer. Its one record has no id, so a batch that is read is refused 400. */
  async function sync(instanceId: string): Promise<{ status: number; error?: string }> {
    peers.set(instanceId, peer(instanceId));
    const result = await new (FederationSync as any)().post(signBodyFresh({ instanceId, records: [{ table: "Agent" }], lamportClock: 1 }, kp.secretKey));
    expect(peers.get(instanceId)).toEqual(peer(instanceId));
    return { status: result.status, error: (await readBody(result)).error };
  }
  const READ = { status: 400, error: "invalid_sync_batch_key" };

  /** The answer to a batch as it is given, with the stored Peer row as it is given. */
  async function answerTo(body: unknown, stored?: Record<string, unknown>): Promise<number> {
    peers.clear();
    if (stored) peers.set(HUB_ID, stored);
    return (await new (FederationSync as any)().post(body)).status;
  }

  it("a pairing answers 409 own_instance_id, consumes NO token and writes NO peer", async () => {
    const token = "pair-token-own-id";
    tokens.set(token, { id: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const result = await makePair().post(spokeSignedBody(token, { instanceId: HUB_ID }));
    expect(result.status).toBe(409);
    expect((await readBody(result)).error).toBe("own_instance_id");
    expect(tokens.get(token)?.consumedBy).toBeUndefined();
    expect(peers.size).toBe(0);
  });

  it("a sync answers 409 own_instance_id before the records are read; another peer's records are read", async () => {
    expect(await sync(HUB_ID)).toEqual({ status: 409, error: "own_instance_id" });
    expect(await sync("flair_other")).toEqual(READ);
  });

  it("with several Instance rows a sync is refused for each of their ids, and only for them", async () => {
    instanceRows = [ROW_A, ROW_B];
    for (const row of instanceRows) expect(await sync(String(row.id))).toEqual({ status: 409, error: "own_instance_id" });
    expect(await sync("flair_other")).toEqual(READ);
  });

  it("with several Instance rows a pairing with one of their ids answers 409 multiple_instance_rows", async () => {
    instanceRows = [ROW_A, ROW_B];
    const result = await makePair().post(spokeSignedBody("unused", { instanceId: ROW_A.id }));
    expect([result.status, (await readBody(result)).error]).toEqual([409, "multiple_instance_rows"]);
  });

  it.each([["a list", [HUB_ID]], ["an object", { id: HUB_ID }]])("an instanceId in %s answers 400 on both routes", async (_form, instanceId) => {
    const token = "pair-token-own-id-form";
    tokens.set(token, { id: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const paired = await makePair().post(spokeSignedBody(token, { instanceId: instanceId as any }));
    expect([paired.status, (await readBody(paired)).error]).toEqual([400, "instanceId and publicKey required"]);
    expect(tokens.get(token)?.consumedBy).toBeUndefined();
    expect(peers.size).toBe(0);
    const synced = await new (FederationSync as any)().post(signBodyFresh({ instanceId, records: [], lamportClock: 1 }, kp.secretKey));
    expect([synced.status, (await readBody(synced)).error]).toEqual([400, "instanceId and records[] required"]);
  });

  it.each([["one Instance row", null], ["an Instance table that cannot be read", [{}, ROW_A]]])("a sync is checked for its peer and signature first (%s)", async (_state, unreadable) => {
    if (unreadable) instanceRows = unreadable;
    const batch = { instanceId: HUB_ID, records: [], lamportClock: 1 };
    const signed = () => signBodyFresh({ ...batch }, kp.secretKey);
    expect(await answerTo({ ...batch }, peer(HUB_ID))).toBe(401);
    expect(await answerTo(signBodyFresh({ ...batch }, nacl.sign.keyPair().secretKey), peer(HUB_ID))).toBe(401);
    expect(await answerTo(signed())).toBe(403);
    expect(await answerTo(signed(), { ...peer(HUB_ID), status: "revoked" })).toBe(403);
    expect(await answerTo(signed(), peer(HUB_ID))).toBe(unreadable ? 503 : 409);
  });

  it("without an Instance row there is no own id, and the records are read", async () => {
    instanceRows = [];
    expect(await sync(HUB_ID)).toEqual(READ);
  });

  it("a sync answers 503 instance_identity_unreadable when the Instance table cannot be read", async () => {
    instanceRows = [{}, ROW_A];
    expect(await sync("flair_other")).toEqual({ status: 503, error: "instance_identity_unreadable" });
  });
});
