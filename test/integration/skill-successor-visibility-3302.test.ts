// Skill successor visibility — real Harper.
//
// A skill successor stores the body's visibility, else the predecessor's
// valid (private or shared) stored visibility, else the durability-keyed
// default. A null visibility
// counts as none named. The same builder serves PUT /Memory, POST /Memory
// and POST /FeedMemories, so all three routes are exercised here.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  startHarper,
  stopHarper,
  type HarperInstance,
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
} from "../helpers/harper-lifecycle";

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

const OWNER = mkAgent("agent-a-3302");
const OTHER = mkAgent("agent-b-3302");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

let harper: HarperInstance;

const basic = () => "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");

/** Refuse to run against anything but this file's own scratch instance. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

async function opsCall(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  expect(res.status, `${String(op.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** The stored row, read by primary key through the operations API. */
async function stored(id: string): Promise<Record<string, any> | null> {
  const rows = await opsCall({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function call(method: string, path: string, body: unknown, auth: TestAgent): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { Authorization: ed25519Header(auth, method, path) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${harper.httpURL}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, text: await res.text() };
}

/** A write under the instance's Basic administrator (the operator source). */
async function callAdmin(method: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { Authorization: basic() };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${harper.httpURL}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, text: await res.text() };
}

const memPath = (id: string) => `/Memory/${encodeURIComponent(id)}`;

function skillBody(id: string, content: string, extra: Record<string, unknown> = {}) {
  return { id, agentId: OWNER.id, content, trigger: `when ${content} applies`, tags: ["skill"], durability: "persistent", ...extra };
}

/** The stored host-pointer row, read by primary key. */
async function storedPointer(memoryId: string): Promise<Record<string, any> | null> {
  const rows = await opsCall({ operation: "search_by_id", database: "flair", table: "MemoryHostSource", ids: [memoryId], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** Insert a row directly, bypassing the Memory resource (a legacy shape). */
async function insertMemoryRaw(record: Record<string, any>): Promise<void> {
  await opsCall({ operation: "insert", database: "flair", table: "Memory", records: [record] });
}
async function seedSkill(visibility: "private" | "shared"): Promise<string> {
  const id = `skill-3302-${randomUUID()}`;
  const res = await call("PUT", memPath(id), skillBody(id, `seed ${id}`, { visibility }), OWNER);
  expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
  expect((await stored(id))?.visibility).toBe(visibility);
  return id;
}

/** Insert a skill row with an invalid stored visibility (a legacy shape). */
async function seedLegacyInvalidVisibility(): Promise<string> {
  const id = `skill-3302-invalid-${randomUUID()}`;
  const now = new Date().toISOString();
  await insertMemoryRaw({
    id, agentId: OWNER.id, content: `legacy ${id}`, trigger: "when legacy applies",
    tags: ["skill"], durability: "persistent", visibility: "office", archived: false, createdAt: now, updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  const createdAt = new Date().toISOString();
  for (const agent of [OWNER, OTHER]) {
    await opsCall({ operation: "insert", database: "flair", table: "Agent", records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt }] });
  }
  const deadline = Date.now() + 90_000;
  let cycle: { cyclePhase?: string } = {};
  while (cycle.cyclePhase !== "done" && Date.now() < deadline) {
    const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: basic() } });
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(200);
    cycle = JSON.parse(text)?.migrations ?? {};
    if (cycle.cyclePhase !== "done") await new Promise((r) => setTimeout(r, 250));
  }
  expect(cycle.cyclePhase, "the boot migration cycle did not finish").toBe("done");
}, HARPER_START_BUDGET_MS + 100_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("skill successor visibility (real Harper)", () => {
  test("K1: a PUT successor of a private skill with no visibility stores private", async () => {
    const predecessor = await seedSkill("private");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("PUT", memPath(id), skillBody(id, "k1", { supersedes: predecessor }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("K2: a PUT successor of a private skill with a null visibility stores private", async () => {
    const predecessor = await seedSkill("private");
    const id = `skill-3302-${randomUUID()}`;
    const hostSource = { v: 1, host: "openclaw", kind: "run", id: `run-${randomUUID()}` };
    const res = await call("PUT", memPath(id), skillBody(id, "k2", { supersedes: predecessor, visibility: null, hostSource, hostSourceScope: "record" }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await storedPointer(id))?.scopeAtWrite).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("K3: a PUT successor of a shared skill with no visibility stores shared", async () => {
    const predecessor = await seedSkill("shared");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("PUT", memPath(id), skillBody(id, "k3", { supersedes: predecessor }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("shared");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(200);
  }, 120_000);

  test("K4: a PUT to P's id that supersedes P creates a successor storing private", async () => {
    const predecessor = await seedSkill("private");
    const res = await call("PUT", memPath(predecessor), skillBody(predecessor, "k4"), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    const successorId = String(JSON.parse(res.text).id);
    expect(successorId).not.toBe(predecessor);
    const successor = await stored(successorId);
    expect(successor?.id).toBe(successorId);
    expect(successor?.visibility).toBe("private");
    expect((await call("GET", memPath(successorId), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("K5: a POST /Memory successor of a private skill with omitted or null visibility stores private", async () => {
    for (const visibility of [undefined, null]) {
      const predecessor = await seedSkill("private");
      const id = `skill-3302-${randomUUID()}`;
      const extra: Record<string, unknown> = { supersedes: predecessor };
      if (visibility === null) extra.visibility = null;
      const res = await call("POST", "/Memory", skillBody(id, `k5 ${String(visibility)}`, extra), OWNER);
      expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
      expect((await stored(id))?.visibility).toBe("private");
      expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
    }
  }, 180_000);

  test("K6: a same-id re-embed write of a legacy skill with no visibility keeps no visibility", async () => {
    const id = `skill-3302-legacy-${randomUUID()}`;
    const content = `legacy ${id}`;
    const now = new Date().toISOString();
    // A legacy skill row written directly, with no visibility field.
    await insertMemoryRaw({ id, agentId: OWNER.id, content, trigger: "when legacy applies", tags: ["skill"], durability: "persistent", archived: false, createdAt: now, updatedAt: now });
    const res = await call("PUT", memPath(id), { id, agentId: OWNER.id, content, trigger: "when legacy applies", tags: ["skill"], durability: "persistent", embedding: null, embeddingModel: null }, OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    const responseId = String(JSON.parse(res.text).id);
    expect(responseId).toBe(id);
    const row = await stored(responseId);
    expect(row?.id).toBe(id);
    expect(Object.prototype.hasOwnProperty.call(row, "visibility")).toBe(false);
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(200);
  }, 120_000);

  test("K7: a fresh feed skill with no visibility stores the durability default", async () => {
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("POST", "/FeedMemories", skillBody(id, "k7"), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    // enforceSkillDurability forces persistent, whose default visibility is shared.
    expect((await stored(id))?.visibility).toBe("shared");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(200);
  }, 120_000);

  test("K8: a body-named private visibility wins over a shared predecessor", async () => {
    const predecessor = await seedSkill("shared");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("PUT", memPath(id), skillBody(id, "k8", { supersedes: predecessor, visibility: "private" }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("K9: a POST /Memory successor naming private over a shared predecessor stores private", async () => {
    const predecessor = await seedSkill("shared");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("POST", "/Memory", skillBody(id, "k9", { supersedes: predecessor, visibility: "private" }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("K10: a record-scoped POST /Memory successor of a private skill with a null visibility stores a private pointer scope", async () => {
    const predecessor = await seedSkill("private");
    const id = `skill-3302-${randomUUID()}`;
    const hostSource = { v: 1, host: "openclaw", kind: "run", id: `run-${randomUUID()}` };
    const res = await call("POST", "/Memory", skillBody(id, "k10", { supersedes: predecessor, visibility: null, hostSource, hostSourceScope: "record" }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await storedPointer(id))?.scopeAtWrite).toBe("private");
  }, 120_000);

  test("F1: a feed successor of a private skill with no visibility stores private", async () => {
    const predecessor = await seedSkill("private");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("POST", "/FeedMemories", skillBody(id, "f1", { supersedes: predecessor }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("F2: a feed successor of a private skill with a null visibility stores private", async () => {
    const predecessor = await seedSkill("private");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("POST", "/FeedMemories", skillBody(id, "f2", { supersedes: predecessor, visibility: null }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  test("F3: a feed successor naming private over a shared predecessor stores private", async () => {
    const predecessor = await seedSkill("shared");
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("POST", "/FeedMemories", skillBody(id, "f3", { supersedes: predecessor, visibility: "private" }), OWNER);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    expect((await call("GET", memPath(id), undefined, OTHER)).status).toBe(404);
  }, 120_000);

  const successorPaths = [
    (id: string, extra: Record<string, unknown>) => call("PUT", memPath(id), skillBody(id, `s1 put ${id}`, extra), OWNER),
    (id: string, extra: Record<string, unknown>) => call("POST", "/Memory", skillBody(id, `s1 post ${id}`, extra), OWNER),
    (id: string, extra: Record<string, unknown>) => call("POST", "/FeedMemories", skillBody(id, `s1 feed ${id}`, extra), OWNER),
  ];

  test("S1a: an omitted visibility on a successor of a legacy invalid predecessor stores the durability default", async () => {
    for (const send of successorPaths) {
      const predecessor = await seedLegacyInvalidVisibility();
      const id = `skill-3302-${randomUUID()}`;
      const res = await send(id, { supersedes: predecessor });
      expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
      expect((await stored(id))?.visibility).toBe("shared");
    }
    const predecessor = await seedLegacyInvalidVisibility();
    const id = `skill-3302-${randomUUID()}`;
    const res = await call("PUT", memPath(id), skillBody(id, "s1 explicit", { supersedes: predecessor, visibility: "office" }), OWNER);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error).toBe("invalid_visibility");
  }, 180_000);

  test("S1b: a null visibility on a successor of a legacy invalid predecessor stores the durability default", async () => {
    for (const send of successorPaths) {
      const predecessor = await seedLegacyInvalidVisibility();
      const id = `skill-3302-${randomUUID()}`;
      const res = await send(id, { supersedes: predecessor, visibility: null });
      expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
      expect((await stored(id))?.visibility).toBe("shared");
    }
  }, 180_000);

  test("S2: a same-id write naming a different valid visibility stores it and keeps the id", async () => {
    const id = "skill:using-flair";
    const seed = await callAdmin("PUT", memPath(id), skillBody(id, "same-id", { visibility: "private" }));
    expect(seed.status, seed.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    const res = await callAdmin("PUT", memPath(id), skillBody(id, "same-id", { visibility: "shared" }));
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect(String(JSON.parse(res.text).id)).toBe(id);
    const row = await stored(id);
    expect(row?.id).toBe(id);
    expect(row?.visibility).toBe("shared");
  }, 120_000);

  test("S3: a same-id write with visibility omitted on a private row keeps private and the id", async () => {
    const id = "skill:using-flair";
    const seed = await callAdmin("PUT", memPath(id), skillBody(id, "same-id seed", { visibility: "private" }));
    expect(seed.status, seed.text.slice(0, 300)).toBeLessThan(300);
    expect((await stored(id))?.visibility).toBe("private");
    const res = await callAdmin("PUT", memPath(id), skillBody(id, "same-id next"));
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(300);
    expect(String(JSON.parse(res.text).id)).toBe(id);
    const row = await stored(id);
    expect(row?.id).toBe(id);
    expect(row?.visibility).toBe("private");
  }, 120_000);
});
