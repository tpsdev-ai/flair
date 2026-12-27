/**
 * candidate-decision-3597.test.ts — flair#3597, real Harper: a decision that is
 * stored on a memory candidate stands against a later PUT or PATCH of it, and
 * `flair rem reject` sends only its decision.
 *
 * A write is held after its last read of the stored row and before its commit;
 * the other decision is stored meanwhile. `rem promote --to soul` is covered
 * against a listener: test/unit/rem-promote-reject-unknown-2789.test.ts.
 *
 * A PUT or PATCH of a stored memory candidate can change only its decision, and a
 * non-admin agent decides in its own name (flair#3666).
 *
 * Build prerequisite: dist/ (`bun run build && bun run build:cli`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime.js";

const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const POINT = "staged-write-guarded";
const sfx = randomUUID().slice(0, 8);
const mkAgent = (name: string) => ({ id: `${name}-${sfx}`, keys: nacl.sign.keyPair() });
const owner = mkAgent("agent-a");
const other = mkAgent("agent-b");

let harper: HarperInstance;
let pauseDir = "";
let home = "";
let forwarder: Server;
/** The command's writes, and what runs before the next one is passed on. */
const sent: { method: string; path: string; body: any }[] = [];
let beforeWrite: (() => Promise<unknown>) | undefined;

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;
function agentAuth(agent: typeof owner, method: string, path: string): string {
  const [ts, nonce] = [Date.now(), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:${method}:${path}`), agent.keys.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`;
}

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
const candidates = (operation: string, fields: Record<string, unknown>) => op({ operation, database: "flair", table: "MemoryCandidate", ...fields });
const stored = async (id: string): Promise<any> => (await candidates("search_by_id", { ids: [id], get_attributes: ["*"] }))[0];
/** Another writer's change, past every resource. */
const change = (id: string, fields: Record<string, unknown>) => candidates("update", { records: [{ id, ...fields }] });

/** One request as `caller`, an agent or the administrator. */
async function send(caller: typeof owner | "admin", method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${harper.httpURL}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: caller === "admin" ? adminAuth() : agentAuth(caller, method, path) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

let seq = 0;
const row = (id: string, fields: Record<string, unknown> = {}) => ({
  id, agentId: owner.id, claim: `the claim of ${id}`, sourceMemoryIds: ["mem-a", "mem-b"], generatedBy: "a-model",
  generatedAt: "2026-01-01T00:00:00.000Z", status: "pending", ...fields,
});
async function seed(fields: Record<string, unknown> = {}): Promise<string> {
  const id = `cand-${sfx}-${++seq}`;
  await candidates("insert", { records: [row(id, fields)] });
  return id;
}
const theirs = { status: "rejected", reviewerId: "reviewer-a", reviewRationale: "too narrow", decidedAt: "2026-02-01T00:00:00.000Z" };
const decision = { status: "promoted", target: "soul", reviewerId: owner.id, reviewRationale: "it holds", decidedAt: "2026-02-02T00:00:00.000Z" };
const FIXED = "of a stored candidate cannot change: reject the candidate and POST a new one";
const fixed = (id: string, field: string) => ({ status: 409, body: { error: `${field} ${FIXED}`, code: "candidate_fixed", id } });
const absent = (id: string) => ({ status: 404, body: { error: "no candidate has this id: POST a new one to /MemoryCandidate, and the server chooses its id", code: "candidate_not_stored", id } });
const promote = (id: string, reviewerId = "reviewer-a") => send("admin", "POST", "/PromoteMemoryCandidate", { candidateId: id, rationale: "it holds", reviewerId });
const memories = (): Promise<any[]> => op({ operation: "search_by_value", database: "flair", table: "Memory", search_attribute: "agentId", search_value: owner.id, get_attributes: ["*"] });
const refusal = (id: string) => ({ error: "candidate is not pending: rejected by reviewer-a at 2026-02-01T00:00:00.000Z", code: "candidate_not_pending", id });

/** The two forms of a decision: its fields, and the whole row as releases up to v0.64.0 send it. */
const forms: Record<string, (id: string) => Promise<[method: string, body: unknown]>> = {
  "a PATCH of the decision": async () => ["PATCH", decision],
  "a PUT of the whole row": async (id) => ["PUT", { ...(await send(owner, "GET", `/MemoryCandidate/${id}`)).body, ...decision }],
};

const marker = (kind: string) => join(pauseDir, `${kind}.${POINT}`);
/** Hold the write of `run` before its commit, store `meanwhile`, and let it finish. */
async function whileHeld<T>(run: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  for (const kind of ["claimed", "paused", "go", "released"]) rmSync(marker(kind), { force: true });
  writeFileSync(marker("arm"), "");
  const pending = run();
  try {
    for (const deadline = Date.now() + 15_000; !existsSync(marker("paused"));) {
      if (Date.now() > deadline) throw new Error(`the write never paused at ${POINT}`);
      await Bun.sleep(20);
    }
    await meanwhile();
  } finally {
    rmSync(marker("arm"), { force: true });
    writeFileSync(marker("go"), "");
  }
  return pending;
}

/** The built command against the forwarder, as the candidates' owner. */
function flair(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = { HOME: home, NO_COLOR: "1" };
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(FLAIR_|HDB_|HOME$)/.test(key)) env[key] ??= value;
  Object.assign(env, { FLAIR_URL: `http://127.0.0.1:${(forwarder.address() as AddressInfo).port}`, FLAIR_AGENT_ID: owner.id, FLAIR_KEY_DIR: home });
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env, cwd: home }), [join(process.cwd(), "dist", "cli.js"), ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  ensureCliBuild();
  pauseDir = await mkdtemp(join(tmpdir(), "flair-3597-pause-"));
  home = await mkdtemp(join(tmpdir(), "flair-3597-home-"));
  writeFileSync(join(home, `${owner.id}.key`), Buffer.from(owner.keys.secretKey.slice(0, 32)), { mode: 0o600 });
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    if (url.hostname !== "127.0.0.1" || PROTECTED_PORTS.has(url.port)) throw new Error(`refusing ${url.href}: not this file's own Harper`);
  }
  await op({
    operation: "insert", database: "flair", table: "Agent",
    records: [owner, other].map((a) => ({ id: a.id, name: a.id, kind: "agent", role: "agent", status: "active", publicKey: Buffer.from(a.keys.publicKey).toString("base64"), createdAt: "2026-01-01T00:00:00.000Z" })),
  });
  forwarder = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString();
      if (req.method !== "GET") {
        sent.push({ method: req.method!, path: req.url!, body: JSON.parse(body) });
        await beforeWrite?.();
      }
      const answer = await fetch(`${harper.httpURL}${req.url}`, {
        method: req.method, headers: { "Content-Type": "application/json", Authorization: req.headers.authorization ?? "" },
        body: req.method === "GET" ? undefined : body, signal: AbortSignal.timeout(20_000),
      });
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(await answer.text());
    });
  });
  await new Promise<void>((resolve) => forwarder.listen(0, "127.0.0.1", resolve));
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  forwarder?.closeAllConnections();
  forwarder?.close();
  const dataDir = harper?.installDir;
  if (harper) await stopHarper(harper);
  for (const dir of [dataDir, pauseDir, home]) if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}, HARPER_STOP_BUDGET_MS);

for (const [name, form] of Object.entries(forms)) describe(name, () => {
  test("is stored over a pending candidate, by its owner and by an administrator", async () => {
    for (const caller of [owner, "admin"] as const) {
      const id = await seed();
      const [method, body] = await form(id);
      expect((await send(caller, method, `/MemoryCandidate/${id}`, body)).status).toBeLessThan(300);
      expect(await stored(id)).toMatchObject(row(id, decision));
    }
  }, 60_000);

  test("does not replace a decision that is stored before it, or before its commit: 409 names that one", async () => {
    for (const caller of [owner, "admin"] as const) {
      const [before, during] = [await seed(), await seed()];
      const [method, body] = await form(before);
      await change(before, theirs);
      expect(await send(caller, method, `/MemoryCandidate/${before}`, body)).toEqual({ status: 409, body: refusal(before) });
      const [, held] = await form(during);
      expect(await whileHeld(() => send(caller, method, `/MemoryCandidate/${during}`, held), () => change(during, theirs))).toEqual({ status: 409, body: refusal(during) });
      for (const id of [before, during]) {
        const after = await stored(id);
        expect(after).toMatchObject(row(id, theirs));
        expect(after.target ?? null).toBeNull();
      }
    }
  }, 60_000);

  test("does not replace a promotion to memory that is stored before its commit", async () => {
    const id = await seed();
    const [method, body] = await form(id);
    let promotion: any;
    const answer = await whileHeld(() => send(owner, method, `/MemoryCandidate/${id}`, body), async () => {
      promotion = await send("admin", "POST", "/PromoteMemoryCandidate", { candidateId: id, rationale: "it holds", reviewerId: "reviewer-a" });
    });
    expect(promotion.status, JSON.stringify(promotion.body)).toBe(200);
    const { reviewerId, decidedAt } = promotion.body;
    expect(answer).toEqual({ status: 409, body: { error: `candidate is not pending: promoted to memory by ${reviewerId} at ${decidedAt}`, code: "candidate_not_pending", id } });
    expect(await stored(id)).toMatchObject(row(id, { status: "promoted", target: "memory", reviewerId, decidedAt }));
  }, 60_000);

  test("does not recreate a candidate removed after staging and before commit", async () => {
    const id = await seed();
    const [method, body] = await form(id);
    const answer = await whileHeld(() => send(owner, method, `/MemoryCandidate/${id}`, body), () => candidates("delete", { ids: [id] }));
    // The checks run again and find no candidate.
    expect(answer.status).toBe(404);
    expect(await stored(id)).toBeUndefined();
  }, 60_000);

  test("by an agent that does not own the candidate gets the ownership answer, for a decided candidate too", async () => {
    for (const fields of [{}, theirs]) {
      const id = await seed(fields);
      const [method, body] = await form(id);
      const answer = await send(other, method, `/MemoryCandidate/${id}`, body);
      expect(answer.status).toBe(403);
      expect(JSON.stringify(answer.body)).not.toMatch(/reviewer|rejected|pending/);
      expect(await stored(id)).toMatchObject(row(id, fields));
    }
  }, 60_000);
});

test("a field that another writer changes before the commit of a PATCH stays, and the decision is stored", async () => {
  const id = await seed();
  expect((await whileHeld(() => send(owner, "PATCH", `/MemoryCandidate/${id}`, decision), () => change(id, { scopeTag: "tag-a" }))).status).toBeLessThan(300);
  expect(await stored(id)).toMatchObject(row(id, { ...decision, scopeTag: "tag-a" }));
}, 60_000);

// Harper can apply a value such as { __op__: "add", value: 1 } in an update as an operation.
test("a decision that sends the whole candidate back leaves its other fields as they are, a `note` in the shape of a Harper operation too", async () => {
  for (const caller of [owner, "admin"] as const) for (const method of ["PATCH", "PUT"]) {
    const { id: _, ...fields } = row("posted", { claim: `posted ${randomUUID()}`, note: { __op__: "add", value: 1 } });
    const posted = await send(caller, "POST", "/MemoryCandidate", fields);
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const { body: before } = await send(caller, "GET", `/MemoryCandidate/${posted.body}`);
    expect(before).toMatchObject(fields);
    expect((await send(caller, "PATCH", `/MemoryCandidate/${posted.body}`, { claim: before.claim, note: before.note })).status).toBeLessThan(300);
    const answer = await send(caller, method, `/MemoryCandidate/${posted.body}`, { ...before, ...decision });
    expect((await send(caller, "GET", `/MemoryCandidate/${posted.body}`)).body, `${method}: ${JSON.stringify(answer)}`).toEqual({ ...before, ...decision });
    expect(answer.status, method).toBeLessThan(300);
  }
}, 60_000);

test("a PUT or PATCH that names the old `rationalePrompt` is refused when another writer changes it before the commit", async () => {
  for (const method of ["PUT", "PATCH"]) {
    const id = await seed({ rationalePrompt: "a prompt" });
    const body = { ...(method === "PUT" ? await stored(id) : {}), ...decision, rationalePrompt: "a prompt" };
    expect(await whileHeld(() => send(owner, method, `/MemoryCandidate/${id}`, body), () => change(id, { rationalePrompt: "another prompt" }))).toEqual(fixed(id, "rationalePrompt"));
    expect(await stored(id)).toEqual(row(id, { rationalePrompt: "another prompt" }));
  }
}, 60_000);

/** Fields outside the decision, each with another value; `note` is not declared. */
const otherValues: Record<string, unknown> = {
  claim: "another claim", sourceMemoryIds: ["mem-a", "mem-c"], scopeTag: "tag-b", visibilityRuling: "private", visibilityRationale: "another ground",
  generatedBy: "another-model", generatedAt: "2026-01-03T00:00:00.000Z", supersedes: "cand-z", rationalePrompt: "another prompt", note: { a: [2] },
};
const full = { scopeTag: "tag-a", visibilityRuling: "shared", visibilityRationale: "a ground", supersedes: "cand-y", rationalePrompt: "a prompt", note: { a: [1] } };

for (const caller of [owner, "admin"] as const) describe(`the text of a stored candidate, for ${caller === "admin" ? "an administrator" : "its owner"}`, () => {
  test("another value for one of these fields, a null in a PATCH, or a PUT without it is a 409 that names the field; a promotion then stores the staged claim, sources and tag", async () => {
    const id = await seed(full);
    const before = await stored(id);
    for (const [field, value] of Object.entries({ ...otherValues, ...(caller === "admin" ? { agentId: other.id } : {}) })) {
      const { [field]: _, ...without } = before;
      for (const [method, body] of [
        ["PATCH", { [field]: value }], ["PATCH", { ...decision, [field]: value }], ["PATCH", { [field]: null }],
        ["PUT", { ...before, [field]: value }], ["PUT", { ...without, ...decision }],
      ] as const) expect(await send(caller, method, `/MemoryCandidate/${id}`, body), `${method} ${field} ${JSON.stringify(body)}`).toEqual(fixed(id, field));
    }
    expect(await stored(id)).toEqual(before);
    const { status, body } = await promote(id);
    expect(status, JSON.stringify(body)).toBe(200);
    expect((await memories()).find((memory) => memory.id === body.memoryId)).toMatchObject({ content: before.claim, derivedFrom: before.sourceMemoryIds, tags: expect.arrayContaining(["tag-a"]) });
  }, 60_000);

  test("a value for an ordinary field that the candidate lacks is a 409 too, and a null for it is no change", async () => {
    const id = await seed();
    const before = await stored(id);
    for (const field of Object.keys(full)) expect(await send(caller, "PATCH", `/MemoryCandidate/${id}`, { [field]: otherValues[field] }), field).toEqual(fixed(id, field));
    expect(await stored(id)).toEqual(before);
    expect((await send(caller, "PUT", `/MemoryCandidate/${id}`, { ...before, scopeTag: null, ...decision })).status).toBeLessThan(300);
    expect(await stored(id)).toMatchObject(row(id, decision));
    // An object literal inherits `toString`. The PUT leaves out a `note` that is stored as null.
    for (const method of ["PATCH", "PUT"]) {
      const id = await seed({ note: null });
      expect(await send(caller, method, `/MemoryCandidate/${id}`, { ...row(id), toString: "text" })).toEqual(fixed(id, "toString"));
      expect((await send(caller, method, `/MemoryCandidate/${id}`, { ...row(id, decision), toString: null })).status, method).toBeLessThan(300);
      expect(await stored(id)).toMatchObject(row(id, decision));
    }
  }, 60_000);

  test("another claim that arrives while an administrator's promotion or rejection is being committed is a 409, and the decision is stored with the staged claim", async () => {
    for (const [decide, status] of [[(id: string) => promote(id), "promoted"], [(id: string) => send("admin", "PATCH", `/MemoryCandidate/${id}`, theirs), "rejected"]] as const) {
      const id = await seed();
      const answer = await whileHeld(() => decide(id), async () => {
        for (const [method, body] of [["PATCH", {}], ["PUT", row(id)]] as const) expect(await send(caller, method, `/MemoryCandidate/${id}`, { ...body, claim: "another claim" })).toEqual(fixed(id, "claim"));
      });
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
      expect(await stored(id)).toMatchObject(row(id, { status, reviewerId: "reviewer-a" }));
    }
  }, 60_000);

  test("after a delete, a PUT, POST or PATCH with its id and a promotion of it store nothing", async () => {
    for (const fields of [{}, theirs]) {
      const id = await seed(fields);
      expect((await send(caller, "DELETE", `/MemoryCandidate/${id}`)).status).toBeLessThan(300);
      const count = (await memories()).length;
      for (const who of [owner, "admin"] as const) {
        expect(await send(who, "PUT", `/MemoryCandidate/${id}`, row(id, { claim: "another claim" }))).toEqual(absent(id));
        expect(await send(who, "POST", "/MemoryCandidate", row(id, { claim: "another claim" }))).toMatchObject({ status: 400, body: { code: "candidate_id_not_accepted" } });
        expect((await send(who, "PATCH", `/MemoryCandidate/${id}`, theirs)).status).toBe(404);
      }
      expect((await promote(id)).status).toBe(404);
      expect(await stored(id)).toBeUndefined();
      expect(await memories()).toHaveLength(count);
    }
  }, 60_000);

  test("a POST stores a pending candidate under an id that the server chooses; one with an id, a decision or only a reviewer, or without a status, is a 400 and stores nothing", async () => {
    const { id: _, ...fields } = row("posted", { claim: `posted ${randomUUID()}` });
    const nulls = { id: null, target: null, reviewerId: null, reviewRationale: null, decidedAt: null };
    const posted = async () => (await candidates("search_by_value", { search_attribute: "claim", search_value: fields.claim, get_attributes: ["*"] })) as any[];
    for (const [refused, code] of [
      [{ id: "cand-chosen" }, "candidate_id_not_accepted"], [{ id: ["cand", "chosen"] }, "candidate_id_not_accepted"],
      [decision, "candidate_already_decided"], [{ reviewerId: owner.id }, "candidate_already_decided"], [{ status: undefined }, "ValidationError"], [{ status: null }, "ValidationError"],
    ] as const) {
      const answer = await send(caller, "POST", "/MemoryCandidate", { ...fields, ...refused });
      expect([answer.status, answer.body.code], JSON.stringify(answer.body)).toEqual([400, code]);
      expect(await posted()).toEqual([]);
    }
    for (const path of ["/MemoryCandidate/cand-chosen", "/MemoryCandidate/cand-chosen/"]) for (const who of [owner, "admin"] as const) {
      const answer = await send(who, "POST", path, fields);
      expect([path, answer.status, answer.body.code, await posted()]).toEqual([path, 400, "candidate_id_not_accepted", []]);
    }
    for (const [path, sent] of [["/MemoryCandidate", fields], ["/MemoryCandidate/", { ...fields, ...nulls }]] as const) expect((await send(caller, "POST", path, sent)).status).toBe(201);
    const rows = await posted();
    expect(rows.map(({ id, ...rest }) => [/^[0-9a-f-]{36}$/.test(id), Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null))])).toEqual([[true, fields], [true, fields]]);
  }, 60_000);
});

test("another reviewer in the owner's PATCH or PUT is a 403; without one, or with `admin`, the decision names the owner, also over a stored reviewer; an administrator can name another", async () => {
  const { reviewerId: _, ...unnamed } = decision;
  for (const method of ["PATCH", "PUT"]) {
    const id = await seed();
    const body = (of: string, fields: object) => ({ ...(method === "PUT" ? row(of) : {}), ...fields });
    for (const fields of [{ ...decision, reviewerId: "reviewer-a" }, { reviewerId: "reviewer-a" }]) {
      expect(await send(owner, method, `/MemoryCandidate/${id}`, body(id, fields))).toEqual({ status: 403, body: { error: `reviewerId names the agent that sends the decision: leave it out or send ${owner.id}`, code: "reviewer_not_caller", id } });
    }
    expect(await stored(id)).toEqual(row(id));
    for (const fields of [unnamed, { ...decision, reviewerId: "admin" }]) for (const of of [await seed(), await seed({ reviewerId: "reviewer-a" })]) {
      expect((await send(owner, method, `/MemoryCandidate/${of}`, body(of, fields))).status).toBeLessThan(300);
      expect(await stored(of)).toMatchObject(row(of, decision));
    }
    const byAdmin = await seed();
    expect((await send("admin", method, `/MemoryCandidate/${byAdmin}`, body(byAdmin, theirs))).status).toBeLessThan(300);
    expect(await stored(byAdmin)).toMatchObject(row(byAdmin, theirs));
  }
}, 60_000);

test("a PUT that names another id in its body does not write that candidate", async () => {
  const [id, named] = [await seed(), await seed()];
  const before = await stored(named);
  expect(await send(owner, "PUT", `/MemoryCandidate/${id}`, { ...row(id, decision), id: named })).toMatchObject({ status: 403, body: { error: "write_id_not_addressed" } });
  expect(await stored(id)).toEqual(row(id));
  // The URL decides for an administrator.
  expect(await send("admin", "PUT", `/MemoryCandidate/${id}`, { ...row(named, decision) })).toEqual(fixed(id, "claim"));
  expect((await send("admin", "PUT", `/MemoryCandidate/${id}`, { ...row(id, decision), id: named })).status).toBeLessThan(300);
  expect(await stored(id)).toMatchObject(row(id, decision));
  expect(await stored(named)).toEqual(before);
}, 60_000);

test("a PATCH of a candidate that is not stored answers as a GET of it does, and stores nothing", async () => {
  const path = `/MemoryCandidate/none-${sfx}`;
  const absent = await send(owner, "GET", path);
  expect(absent.status).toBe(404);
  for (const caller of [owner, "admin"] as const) expect(await send(caller, "PATCH", path, decision)).toEqual(absent);
  expect(await stored(`none-${sfx}`)).toBeUndefined();
}, 60_000);

test("a PUT and a PATCH of the collection stay a 400, with an id in the body too", async () => {
  const id = await seed();
  for (const method of ["PUT", "PATCH"]) expect((await send("admin", method, "/MemoryCandidate/", row(id, decision))).status).toBe(400);
  expect(await stored(id)).toMatchObject(row(id));
}, 60_000);

test("a list PUT with a decided candidate is a 409 that names it; that candidate is unchanged, and the other one is stored", async () => {
  const [pending, decided] = [await seed(), await seed(theirs)];
  expect(await send("admin", "PUT", "/MemoryCandidate/", [row(pending, decision), row(decided, decision)])).toEqual({ status: 409, body: refusal(decided) });
  expect(await stored(decided)).toMatchObject(row(decided, theirs));
  expect(await stored(pending)).toMatchObject(row(pending, decision));
}, 60_000);

test("an administrator's list PUT stores the decision of its first element and refuses a second one with another claim, or without a stored candidate", async () => {
  for (const [bad, answer] of [
    [(id: string) => row(id, { ...decision, claim: "another claim" }), (id: string) => fixed(id, "claim")],
    [() => row(`none-put-${sfx}`), () => absent(`none-put-${sfx}`)],
  ] as const) {
    const [good, kept] = [await seed(), await seed()];
    expect(await send("admin", "PUT", "/MemoryCandidate/", [row(good, decision), bad(kept)])).toEqual(answer(kept));
    expect(await stored(good)).toMatchObject(row(good, decision));
    expect(await stored(kept)).toEqual(row(kept));
  }
  expect(await stored(`none-put-${sfx}`)).toBeUndefined();
}, 60_000);

test("a list PATCH stores nothing: 400 for an administrator, 403 for a non-admin agent", async () => {
  const ids = [await seed(), await seed(theirs), `none-list-${sfx}`];
  const before = await Promise.all(ids.map(stored));
  for (const [caller, status, error] of [["admin", 400, "body_must_be_object"], [owner, 403, "must address one record by its id"], [other, 403, "must address one record by its id"]] as const) {
    const answer = await send(caller, "PATCH", "/MemoryCandidate/", ids.map((id) => ({ id, ...decision })));
    expect(answer).toMatchObject({ status, body: { error: expect.stringContaining(error) } });
    expect(await Promise.all(ids.map(stored))).toEqual(before);
  }
}, 60_000);

test("a list for one candidate is a 400, and nothing is stored", async () => {
  const id = await seed();
  const before = await stored(id);
  for (const [name, form] of Object.entries(forms)) for (const caller of [owner, "admin"] as const) {
    const [method, body] = await form(id);
    expect((await send(caller, method, `/MemoryCandidate/${id}`, [body])).status, name).toBe(400);
  }
  expect(await stored(id)).toEqual(before);
}, 60_000);

test("the audit log names the user of a PATCH", async () => {
  const id = await seed();
  expect((await send("admin", "PATCH", `/MemoryCandidate/${id}`, decision)).status).toBeLessThan(300);
  const entries = (await candidates("read_audit_log", { search_type: "hash_value", search_values: [id] }))[id];
  expect(entries.map((entry: any) => entry.user_name), JSON.stringify(entries)).toEqual([harper.admin.username, harper.admin.username]);
}, 60_000);

describe("flair rem reject", () => {
  test("sends only the decision; repeated, it says that the candidate is already rejected; both exit 0", async () => {
    const id = await seed();
    sent.length = 0;
    const first = await flair("rem", "reject", id, "--reason", "too narrow", "--reviewer", owner.id);
    expect(first.code, first.stderr).toBe(0);
    expect(sent).toEqual([{ method: "PATCH", path: `/MemoryCandidate/${id}`, body: { ...theirs, reviewerId: owner.id, decidedAt: expect.any(String) } }]);
    expect(await stored(id)).toMatchObject(row(id, sent[0].body));
    const second = await flair("rem", "reject", id, "--reason", "another reason", "--reviewer", "reviewer-b");
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout + second.stderr).toContain(`already rejected on ${sent[0].body.decidedAt} by ${owner.id}`);
    expect(sent).toHaveLength(1);
  }, 90_000);

  test("signed by the owner, a non-admin agent, with --reviewer admin: the owner is stored, and the output names no reviewer", async () => {
    const id = await seed();
    const run = await flair("rem", "reject", id, "--reason", "too narrow", "--reviewer", "admin");
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(`✅ Candidate ${id} rejected\n`);
    expect(await stored(id)).toMatchObject({ status: "rejected", reviewerId: owner.id });
  }, 60_000);

  test("a decision stored between the command's read and its write stands; the command names it and exits 1", async () => {
    const id = await seed();
    beforeWrite = () => change(id, theirs);
    try {
      const run = await flair("rem", "reject", id, "--reason", "another reason", "--reviewer", "reviewer-b");
      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toContain(refusal(id).error);
      expect(run.stdout).not.toContain("rejected");
    } finally { beforeWrite = undefined; }
    expect(await stored(id)).toMatchObject(row(id, theirs));
  }, 60_000);

  test("of a pending candidate, signed by its owner, a non-admin agent, with a --reviewer other than the owner or admin: exit 1 with the server's sentence, and the candidate stays pending", async () => {
    const id = await seed();
    const run = await flair("rem", "reject", id, "--reason", "too narrow", "--reviewer", "reviewer-b");
    expect(run.code, run.stderr).toBe(1);
    expect(run.stderr).toContain(`reviewerId names the agent that sends the decision: leave it out or send ${owner.id}`);
    expect(await stored(id)).toEqual(row(id));
  }, 60_000);
});
