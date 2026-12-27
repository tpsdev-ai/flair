/**
 * candidate-promotion-3639.test.ts — flair#3639, real Harper: `POST
 * /PromoteMemoryCandidate` and `POST /AutoPromoteCandidates` store a new memory,
 * its stamp and the decision together, only over the pending candidate that they
 * read. A refusal creates no new memory and leaves the candidate as it is stored.
 *
 * The call is held before it stages its decision, or after its last read before
 * the commit; another write to the candidate is stored meanwhile.
 *
 * Build prerequisite: dist/ (`bun run build`).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { promotionContentHash } from "../../resources/promotion-binding.ts";

const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const sfx = randomUUID().slice(0, 8);
type Agent = { id: string; keys: nacl.SignKeyPair };

let harper: HarperInstance;
let pauseDir = "";
let seq = 0;

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;
function agentAuth(agent: Agent, method: string, path: string): string {
  const [ts, nonce] = [Date.now(), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.keys.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`;
}

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ database: "flair", ...body }), signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** One request as `caller`, an agent or the administrator. */
async function send(caller: Agent | "admin", method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: caller === "admin" ? adminAuth() : agentAuth(caller, method, path) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** A new agent with one pending candidate. */
async function seed(scopeTag = "adk:app-a:user-a"): Promise<{ owner: Agent; id: string }> {
  const n = ++seq;
  const owner = { id: `agent-${n}-${sfx}`, keys: nacl.sign.keyPair() };
  const id = `cand-${n}-${sfx}`;
  await op({ operation: "insert", table: "Agent", records: [{ id: owner.id, name: owner.id, kind: "agent", role: "agent", status: "active", publicKey: Buffer.from(owner.keys.publicKey).toString("base64"), createdAt: "2026-01-01T00:00:00.000Z" }] });
  await op({ operation: "insert", table: "MemoryCandidate", records: [{ id, agentId: owner.id, claim: `The claim of candidate ${n}.`, sourceMemoryIds: [], scopeTag, generatedBy: "a-model", generatedAt: "2026-01-01T00:00:00.000Z", status: "pending" }] });
  return { owner, id };
}
const candidate = async (id: string): Promise<any> => (await op({ operation: "search_by_id", table: "MemoryCandidate", ids: [id], get_attributes: ["*"] }))[0];
const rowsOf = (table: string, owner: Agent): Promise<any[]> => op({ operation: "search_by_value", table, search_attribute: "agentId", search_value: owner.id, get_attributes: ["*"] });
const memories = (owner: Agent) => rowsOf("Memory", owner);
/** Each write of row `id`: its transaction's time and its user. */
const writes = async (table: string, id: string): Promise<{ at: number; user: string }[]> =>
  (await op({ operation: "read_audit_log", table, search_type: "hash_value", search_values: [id] }))[id].map((entry: any) => ({ at: entry.timestamp, user: entry.user_name }));
/** The memories in the search index of the one worker of this Harper. */
async function indexSize(): Promise<number> {
  const { body } = await send("admin", "GET", "/HealthDetail");
  expect(body.bm25?.state, JSON.stringify(body.bm25)).toBe("ready");
  return body.bm25.size;
}

/** Hold `run` at `point`, run `meanwhile`, and let it finish. */
async function whileHeld<T>(point: string, run: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  const marker = (kind: string) => join(pauseDir, `${kind}.${point}`);
  for (const kind of ["claimed", "paused", "go", "released"]) rmSync(marker(kind), { force: true });
  writeFileSync(marker("arm"), "");
  const pending = run();
  try {
    for (const deadline = Date.now() + 30_000; !existsSync(marker("paused"));) {
      if (Date.now() > deadline) throw new Error(`the call never paused at ${point}`);
      await Bun.sleep(20);
    }
    await meanwhile();
  } finally {
    rmSync(marker("arm"), { force: true });
    writeFileSync(marker("go"), "");
  }
  return pending;
}

const theirs = { status: "rejected", reviewerId: "reviewer-a", reviewRationale: "too narrow", decidedAt: "2026-02-01T00:00:00.000Z" };
const promote = (id: string, reviewerId: string) => send("admin", "POST", "/PromoteMemoryCandidate", { candidateId: id, rationale: "it holds", reviewerId });
/** Another writer's change to a field that no PATCH changes, past every resource. */
const change = (id: string, fields: Record<string, unknown>) => op({ operation: "update", table: "MemoryCandidate", records: [{ id, ...fields }] });
const patch = async (caller: Agent | "admin", id: string, fields: Record<string, unknown>) => expect((await send(caller, "PATCH", `/MemoryCandidate/${id}`, fields)).status).toBe(204);

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  pauseDir = await mkdtemp(join(tmpdir(), "flair-3639-pause-"));
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    if (url.hostname !== "127.0.0.1" || PROTECTED_PORTS.has(url.port)) throw new Error(`refusing ${url.href}: not this file's own Harper`);
  }
  // Makes sure that the index is ready.
  const { owner } = await seed();
  expect((await send(owner, "POST", "/SemanticSearch", { agentId: owner.id, q: "claim" })).status).toBe(200);
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  const dataDir = harper?.installDir;
  if (harper) await stopHarper(harper);
  for (const dir of [dataDir, pauseDir]) if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}, HARPER_STOP_BUDGET_MS);

test("an undisturbed promotion stores the memory, its stamp and the decision in one transaction, as the request's user", async () => {
  const { owner, id } = await seed();
  const [before, size] = [await candidate(id), await indexSize()];
  const { status, body } = await promote(id, "reviewer-b");
  expect([status, body]).toEqual([200, { memoryId: expect.any(String), candidateId: id, reviewerId: "reviewer-b", decidedAt: expect.any(String) }]);
  const [memory] = await memories(owner);
  expect(await candidate(id)).toEqual({
    ...before, status: "promoted", target: "memory", reviewerId: "reviewer-b", reviewRationale: "it holds", decidedAt: body.decidedAt,
    promotedRowId: body.memoryId, promotedRowInstanceToken: memory.instanceToken,
  });
  expect(await memories(owner)).toEqual([expect.objectContaining({
    id: body.memoryId, content: before.claim, durability: "persistent", tags: ["adk:app-a:user-a", "nightly-rem-promoted", `from:${id}`],
    promotionStatus: "approved", promotedBy: "reviewer-b", promotedAt: body.decidedAt, createdAt: body.decidedAt,
  })]);
  const [decision] = (await writes("MemoryCandidate", id)).slice(-1);
  expect(decision.user).toBe(harper.admin.username);
  expect(await writes("Memory", body.memoryId)).toEqual([decision, decision]);
  expect(await indexSize()).toBe(size + 1);
}, 60_000);

const points = [["before the call stages its decision", "promotion-stamp-manual"], ["before the call's commit", "staged-write-guarded"]] as const;
for (const [when, point] of points) {
  test(`a rejection that is stored ${when} stands: 409 names it, and no memory is left`, async () => {
    const { owner, id } = await seed();
    const [before, size] = [await candidate(id), await indexSize()];
    const answer = await whileHeld(point, () => promote(id, "reviewer-b"), () => patch("admin", id, theirs));
    expect(answer).toEqual({ status: 409, body: { error: "candidate is not pending: rejected by reviewer-a at 2026-02-01T00:00:00.000Z", code: "candidate_not_pending", id } });
    expect(await candidate(id)).toEqual({ ...before, ...theirs });
    expect(await memories(owner)).toEqual([]);
    expect(await indexSize()).toBe(size);
  }, 60_000);

  test(`another promotion that is stored ${when} stands: 409 names it, and only its memory is left`, async () => {
    const { owner, id } = await seed();
    const size = await indexSize();
    let other: any;
    const answer = await whileHeld(point, () => promote(id, "reviewer-b"), async () => { other = await promote(id, "reviewer-a"); });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(answer).toEqual({ status: 409, body: { error: `candidate is not pending: promoted to memory by reviewer-a at ${other.body.decidedAt}`, code: "candidate_not_pending", id } });
    expect(await candidate(id)).toMatchObject({ status: "promoted", target: "memory", reviewerId: "reviewer-a", decidedAt: other.body.decidedAt });
    expect((await memories(owner)).map((memory) => memory.id)).toEqual([other.body.memoryId]);
    expect(await indexSize()).toBe(size + 1);
  }, 60_000);

  test(`a candidate that changes ${when} and stays pending: 409 stored_row_changed, and the next promotion stores the changed claim`, async () => {
    const { owner, id } = await seed();
    const [before, size] = [await candidate(id), await indexSize()];
    const claim = "The changed claim.";
    const answer = await whileHeld(point, () => promote(id, "reviewer-b"), () => change(id, { claim }));
    expect([answer.status, answer.body.error]).toEqual([409, "stored_row_changed"]);
    expect(await candidate(id)).toEqual({ ...before, claim });
    expect(await memories(owner)).toEqual([]);
    expect(await indexSize()).toBe(size);
    expect((await promote(id, "reviewer-b")).status).toBe(200);
    expect((await memories(owner)).map((memory) => memory.content)).toEqual([claim]);
  }, 60_000);
}

for (const [how, again] of [
  ["a PUT of the unchanged row", async (owner: Agent, id: string) => expect((await send(owner, "PUT", `/MemoryCandidate/${id}`, (await send(owner, "GET", `/MemoryCandidate/${id}`)).body)).status).toBeLessThan(300)],
  ["a PATCH that names its status", (owner: Agent, id: string) => patch(owner, id, { status: "pending" })],
] as const) for (const [when, point] of points) {
  test(`${how} that is stored ${when}: 409 stored_row_changed, no memory, and the next promotion is stored`, async () => {
    const { owner, id } = await seed();
    const [before, size] = [await candidate(id), await indexSize()];
    const answer = await whileHeld(point, () => promote(id, "reviewer-b"), () => again(owner, id));
    expect([answer.status, answer.body.error]).toEqual([409, "stored_row_changed"]);
    expect(await candidate(id)).toEqual(before);
    expect(await memories(owner)).toEqual([]);
    expect(await indexSize()).toBe(size);
    expect((await promote(id, "reviewer-b")).status).toBe(200);
    expect(await memories(owner)).toHaveLength(1);
  }, 60_000);
}

test("a candidate whose tag would make the memory a skill: 400 that names the tag, no memory, no version record, and the candidate as it was", async () => {
  const { owner, id } = await seed("skill");
  const [before, size] = [await candidate(id), await indexSize()];
  const answer = await promote(id, "reviewer-b");
  expect({ answer, memories: (await memories(owner)).map((memory) => memory.id), versions: await rowsOf("InstructionVersion", owner), candidate: await candidate(id), size: await indexSize() }).toEqual({
    answer: { status: 400, body: { error: 'the candidate\'s scopeTag "skill" would make the memory a skill: nothing was stored' } },
    memories: [], versions: [], candidate: before, size,
  });
}, 60_000);

test("a decided candidate gets the same answer as from PATCH", async () => {
  const { owner, id } = await seed();
  await patch("admin", id, theirs);
  const answer = await promote(id, "reviewer-b");
  expect(answer.status).toBe(409);
  expect(answer).toEqual(await send(owner, "PATCH", `/MemoryCandidate/${id}`, theirs));
  expect(await memories(owner)).toEqual([]);
}, 60_000);

const sweep = (owner: Agent) => send(owner, "POST", "/AutoPromoteCandidates", { agentId: owner.id });
/** The sweep's answer when its one candidate is promoted to `memory`, or skipped. */
const swept = (owner: Agent, { memory, skipped }: { memory?: string; skipped?: { id: string; reason: string } }) => ({
  status: 200,
  body: { agentId: owner.id, promoted: memory ? [memory] : [], skipped: skipped ? [skipped] : [], incomplete: [], unconfirmed: [], count: memory ? 1 : 0, considered: 1 },
});

test("an undisturbed sweep stores the memory, its stamp and the decision in one transaction", async () => {
  const { owner, id } = await seed();
  const [before, size] = [await candidate(id), await indexSize()];
  const answer = await sweep(owner);
  const [memory, ...others] = await memories(owner);
  expect([answer, others]).toEqual([swept(owner, { memory: memory.id }), []]);
  expect(memory).toMatchObject({
    agentId: owner.id, content: before.claim, durability: "persistent", visibility: "private", tags: ["adk:app-a:user-a", "nightly-rem-promoted", "auto-promoted", `from:${id}`],
    promotionStatus: "approved", promotedBy: "machine:adk-auto-promote", createdAt: memory.promotedAt,
  });
  expect(await candidate(id)).toEqual({
    ...before, status: "promoted", target: "memory", reviewerId: "machine:adk-auto-promote", reviewRationale: expect.any(String), decidedAt: memory.promotedAt,
    promotedRowId: memory.id, promotedRowInstanceToken: memory.instanceToken,
  });
  const [decision] = (await writes("MemoryCandidate", id)).slice(-1);
  expect(await writes("Memory", memory.id)).toEqual([decision, decision]);
  expect(await indexSize()).toBe(size + 1);
}, 60_000);

test("a sweep that the administrator starts stores the memory as the candidate's agent", async () => {
  const { owner } = await seed();
  const answer = await send("admin", "POST", "/AutoPromoteCandidates", { agentId: owner.id });
  const [memory, ...others] = await memories(owner);
  expect([answer, others]).toEqual([swept(owner, { memory: memory.id }), []]);
  expect([memory.agentId, JSON.parse(memory.provenance).verified.agentId]).toEqual([owner.id, owner.id]);
}, 60_000);

for (const [when, point] of points) {
  test(`a rejection that is stored ${when.replace("the call", "the sweep")} stands: the candidate is skipped, and no memory is left`, async () => {
    const { owner, id } = await seed();
    const [before, size] = [await candidate(id), await indexSize()];
    const answer = await whileHeld(point, () => sweep(owner), () => patch("admin", id, theirs));
    expect(answer).toEqual(swept(owner, { skipped: { id, reason: "candidate_not_pending" } }));
    expect(await candidate(id)).toEqual({ ...before, ...theirs });
    expect(await memories(owner)).toEqual([]);
    expect(await indexSize()).toBe(size);
  }, 60_000);

  test(`a changed claim that is stored ${when.replace("the call", "the sweep")} stands: the candidate is skipped, no memory is left, and the next sweep stores the changed claim`, async () => {
    const { owner, id } = await seed();
    const [before, size] = [await candidate(id), await indexSize()];
    const claim = "The changed claim.";
    const answer = await whileHeld(point, () => sweep(owner), () => change(id, { claim }));
    expect(answer).toEqual(swept(owner, { skipped: { id, reason: "stored_row_changed" } }));
    expect(await candidate(id)).toEqual({ ...before, claim });
    expect(await memories(owner)).toEqual([]);
    expect(await indexSize()).toBe(size);
    expect((await sweep(owner)).body.count).toBe(1);
    expect((await memories(owner)).map((memory) => memory.content)).toEqual([claim]);
  }, 60_000);

  for (const [other, run, reviewer] of [
    ["the single call", (_owner: Agent, id: string) => promote(id, "reviewer-a"), "reviewer-a"],
    ["another sweep", (owner: Agent) => sweep(owner), "machine:adk-auto-promote"],
  ] as const) test(`a promotion by ${other} that is stored ${when.replace("the call", "the sweep")} stands: the candidate is skipped, and only the other memory is left`, async () => {
    const { owner, id } = await seed();
    const size = await indexSize();
    const answer = await whileHeld(point, () => sweep(owner), async () => expect((await run(owner, id)).status).toBe(200));
    expect(answer).toEqual(swept(owner, { skipped: { id, reason: "candidate_not_pending" } }));
    const [memory, ...others] = await memories(owner);
    expect([memory.promotedBy, others]).toEqual([reviewer, []]);
    expect(await candidate(id)).toMatchObject({ status: "promoted", reviewerId: reviewer, promotedRowId: memory.id });
    expect(await indexSize()).toBe(size + 1);
  }, 60_000);
}

for (const [verdict, point] of [["with a verdict", "staged-write-guarded"], ["without a verdict", "promotion-stamp-committed"]] as const) {
  for (const [change, fields, reason] of [
    ["a rejection", theirs, "candidate_not_pending"],
    ["a changed field", { reviewRationale: "a note" }, "stored_row_changed"],
  ] as const) test(`a candidate that names a memory ${verdict}: ${change} that is stored meanwhile stands, and the candidate is skipped`, async () => {
    const { owner, id } = await seed();
    const [{ claim }, memory, instanceToken] = [await candidate(id), `memory-of-${id}`, randomUUID()];
    const approval = { promotionStatus: "approved", promotedBy: "machine:adk-auto-promote", promotedAt: "2026-01-02T00:00:00.000Z", promotionContentHash: promotionContentHash(claim) };
    await op({ operation: "insert", table: "Memory", records: [{
      id: memory, agentId: owner.id, content: claim, instanceToken, visibility: "private", durability: "persistent", archived: false, createdAt: "2026-01-02T00:00:00.000Z",
      tags: ["adk:app-a:user-a", "nightly-rem-promoted", "auto-promoted", `from:${id}`], ...(verdict === "with a verdict" ? approval : {}),
    }] });
    await op({ operation: "update", table: "MemoryCandidate", records: [{ id, promotedRowId: memory, promotedRowInstanceToken: instanceToken }] });
    const before = await candidate(id);
    const answer = await whileHeld(point, () => sweep(owner), () => patch("admin", id, fields));
    expect(answer).toEqual(swept(owner, { skipped: { id, reason } }));
    expect(await candidate(id)).toEqual({ ...before, ...fields });
    expect((await memories(owner)).map((row) => row.id)).toEqual([memory]);
    if (reason === "stored_row_changed") expect(await sweep(owner)).toEqual(swept(owner, { memory }));
  }, 60_000);
}
