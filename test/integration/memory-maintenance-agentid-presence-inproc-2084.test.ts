// MemoryMaintenance agentId presence on a direct in-process call, on a real
// Harper (flair#2084).
//
// An admin run is fleet-wide only when the request body has no `agentId` field.
// A JSON body cannot carry an `undefined` value, so the HTTP tests in
// memory-maintenance-owner-scope-2084.test.ts never send one; a Harper
// application that calls the resource directly can. This file drives that call
// through the in-process fixture (test/fixtures/inproc-app, op
// `maintainAsAdmin`: `collectionResource(MemoryMaintenance, adminContext(id))`),
// whose body has `agentId` as an own property whose value is `undefined`. That
// call must be refused with 400 naming the field, with every seeded Memory and
// pointer row unchanged on a fresh read; a body with no `agentId` key must still
// run fleet-wide and remove what the seed made removable.
//
// Real Harper, ephemeral instance; every URL is asserted to be this test's own
// instance before the first call.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { cp, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { AGENT_ID_RULE } from "../../src/lib/agent-id-rule.ts";
import { startHarper, stopHarper, HARPER_STOP_BUDGET_MS, type HarperInstance } from "../helpers/harper-lifecycle";

const SFX = Date.now().toString(36);
const PAST = "2000-01-01T00:00:00.000Z";
const POINTER = { v: 1, host: "host-a", kind: "run", id: "run-aaaaaaaa" };
const ADMIN_ID = `mm-presence-admin-${SFX}`;
const OWNER_ID = `mm-presence-owner-${SFX}`;
const SURFACE_ID = `mm-presence-surface-${SFX}`;
/** The policy's refusal of a stored surface principal. */
const DORMANT_BODY = JSON.stringify({ error: "surface_principal_dormant", message: "surface principals are dormant; use a human or agent principal." });
/** The 400 body an admin run's out-of-rule agentId gets, remedy included. */
const AGENT_ID_REFUSAL = {
  error: `agentId must be a string matching ${AGENT_ID_RULE}`,
  remedy:
    "for a legacy stored agent id outside this rule, run that agent's own authenticated non-admin " +
    "maintenance (POST /MemoryMaintenance with that agent's credential), which reaches its rows, when the " +
    "stored id can authenticate: the signed TPS-Ed25519 header cannot carry a colon or whitespace. For an " +
    "id the header cannot represent, omit agentId to run fleet-wide, which reaches that agent's rows and " +
    "also expires and archives other agents' eligible rows. A run scoped to an admin agentId needs an id " +
    "that matches the rule.",
};

let harper: HarperInstance;
let appDir = "";

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1" || u.port === "9925" || u.port === "9926" || !(Number(u.port) > 0)) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (!h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} is not an instance this test started`);
  }
}

const basicAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function ops(op: Record<string, unknown>): Promise<string> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation}: ${text.slice(0, 300)}`).toBe(200);
  return text;
}

async function insertRows(table: string, records: unknown[]): Promise<void> {
  await ops({ operation: "insert", database: "flair", table, records });
}

/** Every stored attribute of the rows with this key, read through the operations
 *  API (outside any maintenance transaction) and serialised as read back. */
async function readRows(table: string, attribute: string, value: string): Promise<string> {
  const text = await ops({
    operation: "search_by_value",
    database: "flair",
    table,
    search_attribute: attribute,
    search_type: "equals",
    search_value: value,
    get_attributes: ["*"],
  });
  return JSON.stringify(JSON.parse(text));
}
const readPointer = (memoryId: string) => readRows("MemoryHostSource", "memoryId", memoryId);
const readMemory = (id: string) => readRows("Memory", "id", id);

function memoryRow(id: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id, agentId: OWNER_ID, content: `${id} body`, contentHash: id, visibility: "shared",
    durability: "permanent", createdAt: PAST, archived: false, instanceToken: randomUUID(),
    // Seeded with a current-model embedding stamp, so the background re-embed
    // has nothing to do and every row stays as seeded unless maintenance acts.
    embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
    ...extra,
  };
}

function pointerRow(memoryId: string, memoryInstanceToken: string): Record<string, unknown> {
  return {
    memoryId,
    hostSource: JSON.stringify(POINTER),
    scopeAtWrite: null,
    authorId: OWNER_ID,
    memoryInstanceToken,
    receivedAt: new Date().toISOString(),
  };
}

/** What one seeded id must look like after a fleet-wide run, which count it
 *  adds to, and its rows as read back right after seeding. */
type Fate = "removed" | "archived" | "kept" | "none";
interface Seeded {
  id: string;
  memory: Fate;
  pointer: Fate;
  counts: "expired" | "archived" | "orphans" | null;
  seededRows: string;
}

/** Every row this file seeded, in seeding order. */
const allSeeded: Seeded[] = [];

const rowsOf = async (id: string) => JSON.stringify({ memory: await readMemory(id), pointer: await readPointer(id) });

/** Seed one row of every kind a fleet-wide run acts on, plus a live control:
 *  an expired ephemeral memory (deleted with its pointer), a memory whose
 *  validity ended (archived, its pointer removed), an orphan pointer whose
 *  Memory row is missing and one whose Memory row is archived (both removed),
 *  and a live memory with its pointer (kept). */
async function seed(tag: string): Promise<Seeded[]> {
  const seeded: Seeded[] = [];
  const add = async (id: string, row: Record<string, unknown> | null, s: Omit<Seeded, "id" | "seededRows">) => {
    const token = row ? (row.instanceToken as string) : randomUUID();
    if (row) await insertRows("Memory", [row]);
    await insertRows("MemoryHostSource", [pointerRow(id, token)]);
    expect(JSON.parse(await readPointer(id)).length, `${id} pointer was seeded`).toBe(1);
    expect(JSON.parse(await readMemory(id)).length, `${id} Memory row was seeded as specified`).toBe(row ? 1 : 0);
    seeded.push({ id, ...s, seededRows: await rowsOf(id) });
  };
  const id = (kind: string) => `mm-presence-${tag}-${kind}-${SFX}`;
  await add(id("expired"), memoryRow(id("expired"), { durability: "ephemeral", expiresAt: PAST }), { memory: "removed", pointer: "removed", counts: "expired" });
  await add(id("ended"), memoryRow(id("ended"), { validTo: PAST }), { memory: "archived", pointer: "removed", counts: "archived" });
  await add(id("missing"), null, { memory: "none", pointer: "removed", counts: "orphans" });
  await add(id("archived"), memoryRow(id("archived"), { archived: true }), { memory: "kept", pointer: "removed", counts: "orphans" });
  await add(id("live"), memoryRow(id("live"), {}), { memory: "kept", pointer: "kept", counts: null });
  allSeeded.push(...seeded);
  return seeded;
}

interface InProcessReply {
  sent: { ownKeys: string[]; undefinedKeys: string[] };
  reply: { ok: true; value: any } | { ok: false; status?: number; body?: string; error?: string };
}

/** One admin maintenance run, called in-process through the fixture. */
async function maintainInProcess(body: Record<string, unknown>, undefinedKeys: string[], agentId = ADMIN_ID): Promise<InProcessReply> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify({ op: "maintainAsAdmin", agentId, body, undefinedKeys }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  const outer = JSON.parse(text);
  expect(outer.ok, text.slice(0, 300)).toBe(true); // control: the fixture op itself ran
  return outer.value as InProcessReply;
}

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  appDir = mkdtempSync(join(tmpdir(), "flair-2084-presence-app-"));
  await cp(join(process.cwd(), "test/fixtures/inproc-app"), appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules/@tpsdev-ai"), { recursive: true });
  await symlink(process.cwd(), join(appDir, "node_modules/@tpsdev-ai/flair"), "dir");
  harper = await startHarper({ cwd: appDir, harperBinDir: process.cwd() });
  assertOwnInstance(harper);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) rmSync(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("MemoryMaintenance agentId presence on a direct in-process admin call (real Harper)", () => {
  it("an admin call whose body has agentId present with the value undefined is refused and changes nothing", async () => {
    const seeded = await seed("undef");

    const { sent, reply } = await maintainInProcess({}, ["agentId"]);
    expect(sent).toEqual({ ownKeys: ["agentId"], undefinedKeys: ["agentId"] }); // control: agentId was an own property holding undefined
    expect(reply.ok, JSON.stringify(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.status, JSON.stringify(reply)).toBe(400); // assertion: a supplied undefined is refused, not read as absent
    expect(JSON.parse(reply.body ?? "null")).toEqual(AGENT_ID_REFUSAL); // assertion: the refusal names the field, the rule and the remedy

    for (const s of seeded) {
      expect(await rowsOf(s.id), `${s.id} Memory or pointer row changed`).toBe(s.seededRows); // assertion: no Memory or pointer row changed (fresh reads)
    }
  }, 90_000);

  it("an admin call naming an agentId outside the agent-id rule is refused with the rule and the remedy", async () => {
    const { sent, reply } = await maintainInProcess({ agentId: "agent/name" }, []);
    expect(sent).toEqual({ ownKeys: ["agentId"], undefinedKeys: [] }); // control: the out-of-rule id was sent as an own property
    expect(reply.ok, JSON.stringify(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.status, JSON.stringify(reply)).toBe(400); // assertion: the out-of-rule id is refused
    expect(JSON.parse(reply.body ?? "null")).toEqual(AGENT_ID_REFUSAL); // assertion: the refusal names the rule and carries the exact remedy
  }, 60_000);

  it("an admin call whose body has no agentId key runs fleet-wide", async () => {
    const own = await seed("absent");
    // Every seeded id still as seeded is in this run's scope: this test's own
    // rows, and the earlier test's rows when its refused call left them in place.
    const inPlay: Seeded[] = [];
    for (const s of allSeeded) if ((await rowsOf(s.id)) === s.seededRows) inPlay.push(s);
    expect(own.every((s) => inPlay.includes(s)), "this test's rows are stored as seeded").toBe(true);
    const expected = { expired: 0, archived: 0, orphans: 0 };
    for (const s of inPlay) if (s.counts) expected[s.counts]++;

    const { sent, reply } = await maintainInProcess({}, []);
    expect(sent).toEqual({ ownKeys: [], undefinedKeys: [] }); // control: the body has no agentId key
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    if (!reply.ok) return;
    const result = reply.value;
    expect(result.stats?.agent, JSON.stringify(result)).toBe("all"); // assertion: an absent agentId is fleet-wide
    expect(result.errors, JSON.stringify(result)).toBe(0);
    expect({ expired: result.expired, archived: result.archived, orphans: result.orphans }).toEqual(expected); // assertion: the run acted on every in-scope row

    for (const s of inPlay) {
      const seededRows = JSON.parse(s.seededRows);
      const memoryText = await readMemory(s.id);
      const memory = JSON.parse(memoryText);
      if (s.memory === "removed" || s.memory === "none") expect(memory, `${s.id} Memory row is stored`).toEqual([]);
      if (s.memory === "archived") expect(memory[0]?.archived, `${s.id} Memory row was not archived`).toBe(true);
      if (s.memory === "kept") expect(memoryText, `${s.id} Memory row changed`).toBe(seededRows.memory);
      const pointer = await readPointer(s.id);
      if (s.pointer === "removed") expect(pointer, `${s.id} pointer was not removed`).toBe("[]");
      if (s.pointer === "kept") expect(pointer, `${s.id} live pointer changed`).toBe(seededRows.pointer);
    }
  }, 90_000);
});

describe("MemoryMaintenance on a direct in-process admin call by a stored surface principal (real Harper)", () => {
  it("an adminContext call naming a surface principal is refused and changes no seeded row", async () => {
    const seeded = await seed("surface");
    const at = new Date().toISOString();
    await insertRows("Agent", [{ id: SURFACE_ID, name: SURFACE_ID, displayName: SURFACE_ID, kind: "surface", type: "agent", role: "agent", admin: false, status: "active", publicKey: "pending", defaultTrustTier: "unverified", createdAt: at, updatedAt: at }]);
    expect(JSON.parse(await readRows("Agent", "id", SURFACE_ID))[0]?.kind).toBe("surface"); // control: the principal is stored as a surface

    const { reply } = await maintainInProcess({}, [], SURFACE_ID);
    expect(reply.ok, JSON.stringify(reply)).toBe(false);
    if (reply.ok) return;
    expect({ status: reply.status, body: reply.body }).toEqual({ status: 403, body: DORMANT_BODY }); // assertion: the policy refuses the surface principal

    for (const s of seeded) {
      expect(await rowsOf(s.id), `${s.id} Memory or pointer row changed`).toBe(s.seededRows); // assertion: no Memory or pointer row changed (fresh reads)
    }
  }, 90_000);
});

/** A standard Memory row and a pending MemoryCandidate row owned by `owner`,
 *  with their rows as read back right after seeding. */
async function seedHandlerRows(tag: string, owner: string): Promise<{ memoryId: string; candidateId: string; rows: string }> {
  const memoryId = `mm-handler-${tag}-mem-${SFX}`;
  const candidateId = `mm-handler-${tag}-cand-${SFX}`;
  const now = new Date().toISOString();
  await insertRows("Memory", [memoryRow(memoryId, { agentId: owner, durability: "standard", createdAt: now })]);
  await insertRows("MemoryCandidate", [{ id: candidateId, agentId: owner, claim: "A seeded lesson.", generatedAt: now, status: "pending" }]);
  return { memoryId, candidateId, rows: await handlerRows(memoryId, candidateId) };
}
const handlerRows = async (memoryId: string, candidateId: string) =>
  JSON.stringify({ memory: await readMemory(memoryId), candidate: await readRows("MemoryCandidate", "id", candidateId) });

/** One handler's post, called in-process through the fixture as
 *  `adminContext(agentId)` (asAdmin) or `agentContext(agentId)`. */
async function postInProcess(handler: string, agentId: string, asAdmin: boolean, body: Record<string, unknown>): Promise<InProcessReply["reply"]> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify({ op: "postInProcess", handler, agentId, asAdmin, body }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

/** The seeded ids an admitted call's reply lists: gathered memories,
 *  consolidation candidates, or skipped promotion candidates. */
function listedIds(handler: string, value: any): string[] {
  if (handler === "ReflectMemories") return (value?.memories ?? []).map((m: any) => m.id);
  if (handler === "ConsolidateMemories") return (value?.candidates ?? []).map((c: any) => c.memory?.id);
  return (value?.skipped ?? []).map((s: any) => s.id);
}

describe("ReflectMemories, AutoPromoteCandidates and ConsolidateMemories on a direct in-process call by a stored surface principal (real Harper)", () => {
  beforeAll(async () => {
    const at = new Date().toISOString();
    const agent = (id: string, kind: string) => ({ id, name: id, displayName: id, kind, type: "agent", role: "agent", admin: false, status: "active", publicKey: "pending", defaultTrustTier: "unverified", createdAt: at, updatedAt: at });
    await ops({ operation: "upsert", database: "flair", table: "Agent", records: [agent(SURFACE_ID, "surface"), agent(ADMIN_ID, "agent"), agent(OWNER_ID, "agent")] });
    for (const [id, kind] of [[SURFACE_ID, "surface"], [ADMIN_ID, "agent"], [OWNER_ID, "agent"]]) {
      expect(JSON.parse(await readRows("Agent", "id", id))[0]?.kind).toBe(kind); // control: each principal's stored kind
    }
  }, 60_000);

  // adminContext: the surface principal and an admin control each name the
  // owner's rows. agentContext: the surface principal names its own rows, and
  // the owner's own call is the control.
  for (const handler of ["ReflectMemories", "AutoPromoteCandidates", "ConsolidateMemories"]) {
    for (const asAdmin of [true, false]) {
      const kind = asAdmin ? "adminContext" : "agentContext";
      it(`${handler}: an ${kind} call by a surface principal is refused and changes no seeded row; an agent principal's same call is admitted`, async () => {
        const tag = `${handler}-${kind}`;
        const surfaceTarget = asAdmin ? OWNER_ID : SURFACE_ID;
        const body = (agentId: string) => (handler === "ConsolidateMemories" ? { agentId, scope: "standard" } : { agentId });
        const surfaceRows = await seedHandlerRows(`${tag}-surface`, surfaceTarget);

        const refused = await postInProcess(handler, SURFACE_ID, asAdmin, body(surfaceTarget));
        expect({ ok: refused.ok, status: (refused as any).status, body: (refused as any).body }, JSON.stringify(refused).slice(0, 300)).toEqual({ ok: false, status: 403, body: DORMANT_BODY }); // assertion: the policy refuses the surface principal
        expect(await handlerRows(surfaceRows.memoryId, surfaceRows.candidateId), "a seeded row changed").toBe(surfaceRows.rows); // assertion: no seeded row changed (fresh reads)

        const controlRows = await seedHandlerRows(`${tag}-control`, OWNER_ID);
        const admitted = await postInProcess(handler, asAdmin ? ADMIN_ID : OWNER_ID, asAdmin, body(OWNER_ID));
        expect(admitted.ok, JSON.stringify(admitted)).toBe(true); // control: the agent principal's call is admitted
        if (!admitted.ok) return;
        const listed = listedIds(handler, admitted.value);
        expect(listed, JSON.stringify(admitted.value).slice(0, 500)).toContain(handler === "AutoPromoteCandidates" ? controlRows.candidateId : controlRows.memoryId); // control: the admitted call reads the owner's seeded row
      }, 90_000);
    }
  }
});
