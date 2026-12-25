// federation-merge-commit-check-3489.test.ts — flair#3489 slice 5, against a
// REAL Harper: a federated record is written only over the row its merge read.
// When that row changed, the record is decided once more on the row stored now,
// within the record's one deadline; a removed row stays removed.
//
// Each case holds the merge at a named pause point (its last one before the
// commit, unless the case says otherwise) while another writer commits. The
// ordinary merges have their own files. On a real Harper: confirm-stored-row-2450
// and federation-memory-merge-confirm-2475 (existing rows), federation-receiver-2455
// and federation-agent-field-scope-2665 (new Memory and Agent rows). With a fake
// table: federation-merge-originator-instance (new and newer rows).
//
// Build prerequisite: dist/resources/*.js (`bun run build`).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signBodyFresh } from "../../resources/federation-crypto.js";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper } from "../helpers/harper-lifecycle";
import { linkComponentDependencies } from "../helpers/component-harper-links";

const MERGE_COMMIT = "federation-merge-commit";
const MERGE_DECIDED = "federation-merge";
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
const PEER = "fmc-peer";
const CREATED = "2026-01-02T03:04:05.000Z";
const peerKeys = nacl.sign.keyPair();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Test-only resource: another writer of one row. Its transaction reads the row
 *  and stages the change at once, and commits when its go file appears. */
const RESOURCE_SRC = `import { Resource, databases } from "harper";
import { withOwnedTransaction } from "./request-transaction.js";
import { existsSync, writeFileSync } from "node:fs";
export class FederationMergeWriter3489 extends Resource {
  async post(data) {
    await withOwnedTransaction(this.getContext(), async (ctx) => {
      const table = databases.flair[data.table];
      await table.get(data.id, ctx);
      await table.update(data.id, data.fields, ctx);
      writeFileSync(process.env.FLAIR_TEST_HOLD_DIR + "/staged." + data.id, "staged");
      const deadline = Date.now() + 15000;
      while (!existsSync(process.env.FLAIR_TEST_HOLD_DIR + "/go." + data.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    });
    return { done: true };
  }
}
`;

let harper: any;
let appDir: string;
let pauseDir: string;
let holdDir: string;
const admin = { id: `fmc-admin-${randomUUID().slice(0, 8)}`, keys: nacl.sign.keyPair() };

const publicKey = (): string => Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
const basic = (): string => `Basic ${Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64")}`;
const pauseFile = (kind: string, point: string): string => join(pauseDir, `${kind}.${point}`);

function signedHeader(method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const signature = nacl.sign.detached(new TextEncoder().encode(`${admin.id}:${ts}:${nonce}:${method}:${path}`), admin.keys.secretKey);
  return `TPS-Ed25519 ${admin.id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`;
}

async function send(method: string, path: string, body: unknown, authorization?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify({ database: "flair", ...operation }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(operation.operation)}: ${text.slice(0, 200)}`).toBe(200);
  return JSON.parse(text);
}

const insert = (table: string, row: Record<string, unknown>) => ops({ operation: "insert", table, records: [row] });

async function rowIn(table: string, id: string): Promise<any | null> {
  return (await ops({ operation: "search_by_id", table, ids: [id], get_attributes: ["*"] }))[0] ?? null;
}

/** An agent the peer registered: the peer is its recorded home, and `fromPeer`
 *  is the peer's row of it, with another name. */
async function seedAgent(): Promise<{ id: string; fromPeer: Record<string, unknown> }> {
  const id = `fmc-${randomUUID().slice(0, 8)}`;
  const row = { id, name: "stored", role: "agent", admin: false, status: "active", publicKey: publicKey(), originatorInstanceId: PEER, createdAt: CREATED, updatedAt: CREATED };
  await insert("Agent", { ...row, runtime: "stored" });
  return { id, fromPeer: { ...row, name: "from peer" } };
}

/** Push one signed record as the paired peer. */
async function push(table: string, id: string, updatedAt: string, fields: Record<string, unknown>): Promise<any> {
  const records = [{ originatorInstanceId: PEER, table, id, updatedAt, data: { ...fields, id, updatedAt } }];
  const res = await send("POST", "/FederationSync", signBodyFresh({ instanceId: PEER, records, lamportClock: Date.now() }, peerKeys.secretKey));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

function clear(point: string): void {
  for (const kind of ["arm", "claimed", "paused", "go", "released"]) rmSync(pauseFile(kind, point), { force: true });
}

function arm(point: string): void {
  clear(point);
  writeFileSync(pauseFile("arm", point), "");
}

const go = (point: string): void => writeFileSync(pauseFile("go", point), "");

/** The file's text once it is non-empty; fails the case at the deadline. */
async function reached(path: string, ms = 20_000): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    } catch {
      // Not written yet.
    }
    await sleep(10);
  }
  throw new Error(`${path} was not written within ${ms} ms`);
}

/** Start the other writer and return once its change is staged. */
async function startWriter(table: string, id: string, fields: Record<string, unknown>): Promise<() => Promise<void>> {
  for (const kind of ["staged", "go"]) rmSync(join(holdDir, `${kind}.${id}`), { force: true });
  const pending = send("POST", "/FederationMergeWriter3489", { table, id, fields }, basic());
  await reached(join(holdDir, `staged.${id}`));
  return async () => {
    writeFileSync(join(holdDir, `go.${id}`), "go");
    expect(await pending).toEqual({ status: 200, body: { done: true } });
  };
}

/** Hold `merge` before its commit, run `commitChange` to its end, release the merge. */
async function changeBeforeCommit(merge: () => Promise<any>, commitChange: () => Promise<unknown>, whileHeld?: () => Promise<unknown>): Promise<any> {
  arm(MERGE_COMMIT);
  const pending = merge();
  await reached(pauseFile("paused", MERGE_COMMIT));
  try {
    await commitChange();
    await whileHeld?.();
  } finally {
    go(MERGE_COMMIT);
  }
  expect(await reached(pauseFile("released", MERGE_COMMIT))).toBe("go");
  return pending;
}

const command = (body: Record<string, unknown>) => send("POST", "/AgentAdminMutation", body, basic());

async function versionFor(id: string, purpose: string): Promise<string> {
  const prepared = await command({ op: "prepare", id, for: purpose });
  expect(typeof prepared.body.version, JSON.stringify(prepared)).toBe("string");
  return prepared.body.version;
}

interface AdminChange {
  name: string;
  /** Where the change is held once it is staged. */
  point: string;
  /** Why the peer's older record is refused after the change; without it, it is merged and loses. */
  refusal?: string;
  prepare: (id: string) => Promise<{ run: () => Promise<{ status: number; body: any }>; stored: Record<string, unknown> | null }>;
}

const CHANGES: AdminChange[] = [
  {
    name: "status",
    point: "agent-admin-mutation-after-stage",
    refusal: "agent_status_not_federated",
    prepare: async (id) => ({ run: () => command({ op: "status", id, status: "deactivated" }), stored: { status: "deactivated" } }),
  },
  {
    name: "promote",
    point: "agent-admin-mutation-after-stage",
    prepare: async (id) => ({ run: () => command({ op: "promote", id, defaultTrustTier: "endorsed" }), stored: { defaultTrustTier: "endorsed" } }),
  },
  {
    name: "rotateKey",
    point: "agent-admin-mutation-rotation-after-stage",
    prepare: async (id) => {
      const next = publicKey();
      const expectedVersion = await versionFor(id, "rotateKey");
      return { run: () => command({ op: "rotateKey", id, expectedVersion, publicKey: next }), stored: { publicKey: next } };
    },
  },
  {
    name: "remove",
    point: "agent-admin-mutation-remove-after-stage",
    refusal: "merge_target_changed",
    prepare: async (id) => {
      const expectedVersion = await versionFor(id, "remove");
      return { run: () => command({ op: "remove", id, expectedVersion }), stored: null };
    },
  },
  {
    name: "PATCH role",
    point: "agent-verb-before-commit",
    prepare: async (id) => ({ run: () => send("PATCH", `/Agent/${id}`, { role: "admin" }, signedHeader("PATCH", `/Agent/${id}`)), stored: { role: "admin", admin: true } }),
  },
];

/** The administrator's change is staged first; it commits while `merge` is held before its own commit. */
async function adminChangeBeforeCommit(change: AdminChange, id: string, merge: () => Promise<any>, whileHeld?: () => Promise<unknown>): Promise<{ answer: any; stored: Record<string, unknown> | null }> {
  const prepared = await change.prepare(id);
  arm(change.point);
  const pending = prepared.run();
  await reached(pauseFile("paused", change.point));
  const answer = await changeBeforeCommit(merge, async () => {
    go(change.point);
    const done = await pending;
    expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
  }, whileHeld);
  return { answer, stored: prepared.stored };
}

const past = () => new Date(Date.now() - 2_000).toISOString();
const later = () => new Date(Date.now() + 60_000).toISOString();

function buildApp(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-3489-merge-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, "dist", "resources", "Federation.js"))) {
    throw new Error("federation-merge-commit-check-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(dir, "dist", "resources", "zz-test-federation-merge-writer-3489.js"), RESOURCE_SRC);
  linkComponentDependencies(dir);
  return dir;
}

beforeEach(() => {
  for (const point of [MERGE_COMMIT, MERGE_DECIDED]) clear(point);
});

beforeAll(async () => {
  appDir = buildApp();
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-merge-pause-"));
  holdDir = mkdtempSync(join(tmpdir(), "flair-3489-merge-hold-"));
  harper = await startHarper({
    cwd: appDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir, FLAIR_TEST_PAUSE_LIMIT_MS: "40000", FLAIR_TEST_HOLD_DIR: holdDir },
  });
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (harper.external || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error("refusing: not this file's own Harper");
  }
  await insert("Agent", { id: admin.id, name: admin.id, role: "admin", admin: true, status: "active", publicKey: Buffer.from(admin.keys.publicKey).toString("base64"), createdAt: CREATED });
  await insert("Peer", { id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: CREATED });
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  for (const dir of [appDir, pauseDir, holdDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("an administrator's change that commits before the merge's commit", () => {
  for (const change of CHANGES) {
    test(`${change.name}: the change stands against an older record`, async () => {
      const { id, fromPeer } = await seedAgent();
      const stamp = past();
      const { answer, stored } = await adminChangeBeforeCommit(change, id, () => push("Agent", id, stamp, fromPeer));
      const row = await rowIn("Agent", id);
      if (stored === null) expect(row).toBeNull();
      else expect(row).toMatchObject({ ...stored, name: "stored" });
      expect(answer.refused).toEqual(change.refusal ? [{ table: "Agent", id, reason: change.refusal }] : []);
      expect(answer.merged).toBe(change.refusal ? 0 : 1);
    }, 60_000);
  }

  test("a record stamped later than the change is stored beside it by the second decision", async () => {
    const { id, fromPeer } = await seedAgent();
    const { answer, stored } = await adminChangeBeforeCommit(CHANGES[1], id, () => push("Agent", id, later(), fromPeer));
    expect(answer.merged, JSON.stringify(answer)).toBe(1);
    expect(await rowIn("Agent", id)).toMatchObject({ ...stored, name: "from peer" });
  }, 60_000);

  test("past the record's deadline there is no second decision, and the next sync stores the record", async () => {
    const { id, fromPeer } = await seedAgent();
    const stamp = later();
    const { answer, stored } = await adminChangeBeforeCommit(CHANGES[1], id, () => push("Agent", id, stamp, fromPeer), () => sleep(11_000));
    expect(answer.indeterminate, JSON.stringify(answer)).toEqual([{ table: "Agent", id }]);
    await sleep(1_500);
    expect(await rowIn("Agent", id)).toMatchObject({ ...stored, name: "stored" });
    expect((await push("Agent", id, stamp, fromPeer)).merged).toBe(1);
    expect(await rowIn("Agent", id)).toMatchObject({ ...stored, name: "from peer" });
  }, 60_000);
});

test("an administrator's change that starts after the merge and commits first stands beside a later record", async () => {
  const { id, fromPeer } = await seedAgent();
  const answer = await changeBeforeCommit(() => push("Agent", id, later(), fromPeer), async () => {
    expect((await command({ op: "promote", id, defaultTrustTier: "endorsed" })).status).toBe(200);
  });
  expect(answer.merged, JSON.stringify(answer)).toBe(1);
  expect(await rowIn("Agent", id)).toMatchObject({ defaultTrustTier: "endorsed", name: "from peer" });
}, 60_000);

test("an agent that becomes an administrator before the merge's commit keeps its key against a later record of its home", async () => {
  const { id, fromPeer } = await seedAgent();
  const promotion = CHANGES.find((change) => change.name === "PATCH role")!;
  const { answer, stored } = await adminChangeBeforeCommit(promotion, id, () => push("Agent", id, later(), { ...fromPeer, publicKey: publicKey() }));
  expect(answer.refused).toEqual([{ table: "Agent", id, reason: "agent_admin_identity_not_federated" }]);
  expect(await rowIn("Agent", id)).toMatchObject({ ...stored, name: "stored", publicKey: fromPeer.publicKey });
}, 60_000);

test("a row that changes in both decisions leaves the record skipped as merge_target_changed", async () => {
  const { id, fromPeer } = await seedAgent();
  const commitFirst = await startWriter("Agent", id, { runtime: "first" });
  let pending: Promise<any> | undefined;
  const answer = changeBeforeCommit(() => (pending = push("Agent", id, later(), fromPeer)), async () => {
    await commitFirst();
    arm(MERGE_DECIDED);
  });
  await reached(pauseFile("paused", MERGE_DECIDED));
  const commitSecond = await startWriter("Agent", id, { runtime: "second" });
  await commitSecond();
  go(MERGE_DECIDED);
  expect((await answer).refused).toEqual([{ table: "Agent", id, reason: "merge_target_changed" }]);
  expect((await pending).merged).toBe(0);
  expect(await rowIn("Agent", id)).toMatchObject({ runtime: "second", name: "stored" });
}, 60_000);

describe("another writer's change that commits before the merge's commit", () => {
  const owner = { agentId: "fmc-owner", createdAt: CREATED, updatedAt: CREATED };
  const cases = [
    { table: "Soul", row: { ...owner, key: "identity", value: "stored" }, field: "value" },
    { table: "Relationship", row: { ...owner, subject: "a", predicate: "manages", object: "stored" }, field: "object" },
    { table: "Memory", row: { ...owner, content: "stored", visibility: "shared", durability: "persistent" }, field: "content" },
  ];
  for (const c of cases) {
    test(`${c.table}: the later change stands against an older record`, async () => {
      const id = `fmc-${randomUUID().slice(0, 8)}`;
      await insert(c.table, { id, ...c.row });
      const stamp = past();
      const commit = await startWriter(c.table, id, { [c.field]: "changed here", updatedAt: new Date().toISOString() });
      const answer = await changeBeforeCommit(() => push(c.table, id, stamp, { ...c.row, [c.field]: "from peer" }), commit);
      expect((await rowIn(c.table, id))[c.field]).toBe("changed here");
      expect(answer.merged, JSON.stringify(answer)).toBe(1);
    }, 60_000);
  }

  // A Message carries no updatedAt of its own: its merge keeps `consumed`.
  test("Message: a message consumed here stays consumed", async () => {
    const id = `fmc-${randomUUID().slice(0, 8)}`;
    await insert("Message", { id, from: "fmc-owner", to: PEER, threadId: id, seq: 1, kind: "message", body: "stored", state: "delivered", createdAt: CREATED });
    const commit = await startWriter("Message", id, { state: "consumed", consumedAt: "2026-01-03T00:00:00.000Z" });
    const answer = await changeBeforeCommit(() => push("Message", id, past(), { state: "failed", failureReason: "from peer" }), commit);
    expect(await rowIn("Message", id)).toMatchObject({ state: "consumed", consumedAt: "2026-01-03T00:00:00.000Z", failureReason: null });
    expect(answer.merged, JSON.stringify(answer)).toBe(1);
  }, 60_000);
});
