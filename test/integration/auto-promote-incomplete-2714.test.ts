// flair#2714 — an auto-promotion whose candidate update throws is reported from
// the candidate's state at a fresh read, and a later sweep can adopt the
// recorded row when its identity is present on the candidate and it passes the
// sweep's checks.
//
// The sweep stores a new Memory row, its stamp and the decision on the candidate
// in one transaction (flair#3639). A row that a pending candidate already names,
// and that passes the sweep's checks, is adopted or stamped first; then the
// sweep attempts to store the decision. docs/rem.md defines what is reported when a promotion
// throws. These cases run against a real ephemeral Harper:
//
//   (a) the update of a candidate that names an approved row throws before it
//       reaches Harper: `incomplete` (memory id, candidate id, error), not
//       `promoted`; still one Memory row; the candidate is still pending.
//   (b) the next sweep, with no fault, adopts the recorded row: the candidate
//       ends `promoted`, still one Memory row, reported under `promoted`.
//   (c) the per-call cap counts a promotion of a new row whose candidate update
//       throws, and an adoption.
//   (d) a recorded row that is no longer the row the sweep wrote (another
//       owner, another incarnation token, archived, other content, another
//       visibility, durability or tag set, or deleted) or whose approval is
//       not this sweep's own (another reviewer, another status, a binding that
//       does not match its content, or no promotedAt) is not adopted.
//   (e) the promotion of a new row commits and then throws: reported
//       `promoted`, and the next sweep has nothing left to promote.
//   (f) the update throws and the confirming read fails: `unconfirmed`.
//   (g) an owner edit between the adoption's selection and its lock: the
//       candidate is not marked promoted pointing at the edited row.
//   (h) an owner edit that arrives while the adoption holds the lock waits
//       for it; the candidate update is reported promoted, and the edit then
//       clears the verdict on the row the candidate points to.
//   (i) the update throws after a different status was committed: the read
//       finds that status, so the promotion is `unconfirmed` with the status in
//       `readBack`, and the new row is not stored.
//   (j) the candidate names a row without a verdict, and the stamp's
//       post-commit confirmation read fails though the stamp committed: the
//       candidate stays pending and the next sweep adopts the committed row.
//   (k) four candidates, one rejected meanwhile and one whose promotion throws:
//       the other two are promoted, and the next sweep promotes the one that
//       threw.
//
// Two separate test seams, both off unless the test turns them on:
//
//   - A TEST-ONLY module, installed into a PRIVATE composed copy of the built
//     component (the componentWithRetryProbe pattern,
//     test/helpers/federation-retry-probe-component.ts) and not part of the
//     package. It wraps MemoryCandidate.update for an update that sets
//     `status: "promoted"` on a candidate the test arms with a marker file
//     under FLAIR_TEST_PAUSE_DIR (each arm file is consumed when it fires):
//       arm.candidate-update-fail.<id>            throw before Harper's update;
//       arm.candidate-update-fail-unreadable.<id> the same, and the next
//                                                 MemoryCandidate.get for <id>
//                                                 throws;
//       arm.candidate-update-commit-throw.<id>    let the transaction that holds
//                                                 the update commit, then throw;
//       arm.candidate-update-commit-other-throw.<id>
//                                                 commit the same fields with
//                                                 status "rejected" in another
//                                                 transaction, then throw.
//     It also wraps Memory.update and Memory.get for the stamp's confirmation
//     read of a promoted row (see STAMP_CONFIRM_FAIL):
//       arm.stamp-confirm-fail.<agentId>          the stamp's post-commit
//                                                 confirmation read throws.
//   - Two txn pause points this change adds to the resource itself
//     (`auto-promote-adopt-selected`, `auto-promote-adopt-locked`, through
//     resources/txn-pause-point.ts), used by (g) and (h). They are inert
//     unless FLAIR_ENABLE_TEST_FAULT_INJECTION=1 and an arm file exists; they
//     pause, they never fail a write.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import nacl from "tweetnacl";
import { HarperInstance, startHarper, stopHarper, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { MACHINE_REVIEWER_ADK_AUTO_PROMOTE } from "../../resources/auto-promote-lib.ts";
import { promotionContentHash } from "../../resources/promotion-binding.ts";

const FAULT_MODULE_REL = join("dist", "resources", "zz-test-failing-candidate-update-2714.js");
const FAULT_MESSAGE = "test component: forced candidate update failure (flair#2714)";
const READ_FAULT_MESSAGE = "test component: forced candidate read failure (flair#2714)";
const STAMP_CONFIRM_MESSAGE = "test component: forced stamp confirmation read failure (flair#2694)";
const FAULT_MODULE_SRC = `import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { databases } from "harper";
const table = databases.flair.MemoryCandidate;
const { update, get } = table;
const { transaction } = globalThis;
const readFailNext = new Set();
const throwAfterCommit = new WeakMap();
function consume(dir, kind, id) {
  try {
    unlinkSync(join(dir, "arm." + kind + "." + id));
  } catch {
    return false;
  }
  if (kind !== "candidate-update-commit-throw") fire(dir, kind, id);
  return true;
}
function fire(dir, kind, id) {
  writeFileSync(join(dir, "fired." + kind + "." + id), "");
}
table.update = async function (id, fields, ctx, ...rest) {
  const dir = process.env.FLAIR_TEST_PAUSE_DIR;
  if (dir && fields && fields.status === "promoted" && typeof id === "string" && /^[a-z0-9-]{1,80}$/.test(id)) {
    if (consume(dir, "candidate-update-fail", id)) throw new Error(${JSON.stringify(FAULT_MESSAGE)});
    if (consume(dir, "candidate-update-fail-unreadable", id)) {
      readFailNext.add(id);
      throw new Error(${JSON.stringify(FAULT_MESSAGE)});
    }
    if (consume(dir, "candidate-update-commit-throw", id)) throwAfterCommit.set(ctx, id);
    if (consume(dir, "candidate-update-commit-other-throw", id)) {
      const own = {};
      await transaction(own, () => update.call(this, id, { ...fields, status: "rejected" }, own));
      throw new Error(${JSON.stringify(FAULT_MESSAGE)});
    }
  }
  return update.call(this, id, fields, ctx, ...rest);
};
// resources/request-transaction.ts opens its transactions through the global.
globalThis.transaction = async function (ctx, ...rest) {
  const result = await transaction.call(this, ctx, ...rest);
  const id = throwAfterCommit.get(ctx);
  if (id === undefined) return result;
  throwAfterCommit.delete(ctx);
  fire(process.env.FLAIR_TEST_PAUSE_DIR, "candidate-update-commit-throw", id);
  throw new Error(${JSON.stringify(FAULT_MESSAGE)});
};
table.get = function (id, ...rest) {
  if (typeof id === "string" && readFailNext.delete(id)) throw new Error(${JSON.stringify(READ_FAULT_MESSAGE)});
  return get.call(this, id, ...rest);
};

// flair#2694 item 3: the stamp's post-commit confirmation read fails while the
// stamp itself commits. The write is staged with Memory.update; the reads that
// follow with an explicit empty context are the stamp's pre-commit confirmation
// (the committed row does not show the stamp yet) and, after the commit, the
// write-back's verification read (the committed row shows it); the arm fires on
// the read that shows the stamp, after the commit.
const memory = databases.flair.Memory;
const memoryGet = memory.get;
const memoryUpdate = memory.update;
const stampVerifyPending = new Set();
function promotedOwner(id) {
  const at = id.indexOf("-promoted-");
  const owner = at > 0 ? id.slice(0, at) : "";
  return /^[a-z0-9-]{1,80}$/.test(owner) ? owner : "";
}
memory.update = async function (id, patch, ...rest) {
  const result = await memoryUpdate.call(this, id, patch, ...rest);
  const dir = process.env.FLAIR_TEST_PAUSE_DIR;
  if (dir && patch && patch.promotionStatus === "approved" && typeof id === "string") {
    const owner = promotedOwner(id);
    if (owner && existsSync(join(dir, "arm.stamp-confirm-fail." + owner))) stampVerifyPending.add(id);
  }
  return result;
};
memory.get = async function (id, ctx, ...rest) {
  const dir = process.env.FLAIR_TEST_PAUSE_DIR;
  const committedRead = ctx && typeof ctx === "object" && Object.keys(ctx).length === 0;
  if (dir && committedRead && typeof id === "string" && stampVerifyPending.has(id)) {
    const stored = await memoryGet.call(this, id, ctx, ...rest);
    if (stored && stored.promotionStatus === "approved") {
      const owner = promotedOwner(id);
      const armedNow = owner ? consume(dir, "stamp-confirm-fail", owner) : false;
      stampVerifyPending.delete(id);
      if (armedNow) throw new Error(${JSON.stringify(STAMP_CONFIRM_MESSAGE)});
    }
    return stored;
  }
  return memoryGet.call(this, id, ctx, ...rest);
};
`;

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

/** Refuse any target that is not the ephemeral instance this file started. */
function assertOwnInstance(harper: HarperInstance): void {
  const http = new URL(harper.httpURL);
  const ops = new URL(harper.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
  }
}

async function adminOp(harper: HarperInstance, op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(op),
  });
}

async function authSend(harper: HarperInstance, agent: TestAgent, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(agent, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function seedAgent(harper: HarperInstance, agent: TestAgent): Promise<void> {
  const res = await adminOp(harper, {
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(res.status, `seed agent returned ${res.status}`).toBe(200);
}

/** Seed a PENDING ADK candidate (scopeTag-bearing, the shape the sweep accepts). */
async function seedCandidate(harper: HarperInstance, agentId: string, id: string, claim: string): Promise<void> {
  const res = await adminOp(harper, {
    operation: "insert", database: "flair", table: "MemoryCandidate",
    records: [{
      id, agentId, status: "pending", claim, scopeTag: `adk:app2714:${agentId}`, sourceMemoryIds: [],
      generatedAt: new Date().toISOString(), generatedBy: "test-seed",
    }],
  });
  expect(res.status, `seed candidate ${id} returned ${res.status}: ${(await res.text()).slice(0, 200)}`).toBe(200);
}

async function readCandidate(harper: HarperInstance, id: string): Promise<any> {
  const res = await adminOp(harper, {
    operation: "search_by_hash", database: "flair", table: "MemoryCandidate", hash_values: [id], get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `candidate search returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return (JSON.parse(text) as any[])[0] ?? null;
}

/** Every Memory row owned by `agentId`, read through the admin ops API. */
async function memoryRowsForAgent(harper: HarperInstance, agentId: string): Promise<any[]> {
  const res = await adminOp(harper, {
    operation: "search_by_value", database: "flair", table: "Memory",
    search_attribute: "agentId", search_value: agentId, get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `search_by_value returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  const rows = JSON.parse(text) as any[];
  return Array.isArray(rows) ? rows : [];
}

async function rowsWithClaim(harper: HarperInstance, agentId: string, claim: string): Promise<any[]> {
  return (await memoryRowsForAgent(harper, agentId)).filter((r) => r?.content === claim);
}

async function readMemory(harper: HarperInstance, id: string): Promise<any> {
  const res = await adminOp(harper, {
    operation: "search_by_hash", database: "flair", table: "Memory", hash_values: [id], get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `memory search returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return (JSON.parse(text) as any[])[0] ?? null;
}

async function sweepResponse(harper: HarperInstance, agent: TestAgent, body: Record<string, unknown> = {}): Promise<Response> {
  return authSend(harper, agent, "POST", "/AutoPromoteCandidates", { agentId: agent.id, ...body });
}

async function sweep(harper: HarperInstance, agent: TestAgent, body: Record<string, unknown> = {}): Promise<any> {
  const res = await sweepResponse(harper, agent, body);
  const text = await res.text();
  expect(res.status, `sweep returned ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

async function waitFor(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

let harper: HarperInstance;
let faultDir: string;
let appDir: string;

function arm(kind: string, candidateId: string): void {
  rmSync(join(faultDir, `fired.${kind}.${candidateId}`), { force: true });
  writeFileSync(join(faultDir, `arm.${kind}.${candidateId}`), "");
}
function fired(kind: string, candidateId: string): boolean {
  return existsSync(join(faultDir, `fired.${kind}.${candidateId}`));
}
function armed(kind: string, candidateId: string): boolean {
  return existsSync(join(faultDir, `arm.${kind}.${candidateId}`));
}
const UPDATE_FAIL = "candidate-update-fail";
const UPDATE_FAIL_UNREADABLE = "candidate-update-fail-unreadable";
const COMMIT_THROW = "candidate-update-commit-throw";
const COMMIT_OTHER_THROW = "candidate-update-commit-other-throw";
const STAMP_CONFIRM_FAIL = "stamp-confirm-fail";

/**
 * Arm the pause point `point`, start `trigger`, run `compete` once the trigger
 * is paused there, release, and await the trigger.
 */
async function withPaused<T>(point: string, trigger: () => Promise<Response>, compete: () => Promise<T>) {
  for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(faultDir, `${marker}.${point}`), { force: true });
  writeFileSync(join(faultDir, `arm.${point}`), "");
  const pending = trigger();
  const paused = await waitFor(join(faultDir, `paused.${point}`), 20_000);
  let competed: T | undefined;
  try {
    if (paused) competed = await compete();
  } finally {
    writeFileSync(join(faultDir, `go.${point}`), "");
  }
  const response = await pending;
  const released = paused ? readFileSync(join(faultDir, `released.${point}`), "utf8") : "never paused";
  return { response, competed, released, paused };
}

async function updateRow(table: string, row: Record<string, unknown>): Promise<void> {
  const res = await adminOp(harper, { operation: "update", database: "flair", table, records: [row] });
  expect(res.status, `update of ${table} ${String(row.id)} returned ${res.status}`).toBe(200);
}

/** Promote these candidates and set them back to pending: each then names the
 *  approved row that the sweep wrote. Returns the row ids by candidate id. */
async function seedRecorded(agent: TestAgent, claims: Record<string, string>): Promise<Map<string, string>> {
  await seedAgent(harper, agent);
  for (const [id, claim] of Object.entries(claims)) await seedCandidate(harper, agent.id, id, claim);
  const body = await sweep(harper, agent);
  expect(body.count, JSON.stringify(body)).toBe(Object.keys(claims).length);
  const recorded = new Map<string, string>();
  for (const id of Object.keys(claims)) {
    await updateRow("MemoryCandidate", { id, status: "pending", target: null, reviewerId: null, reviewRationale: null, decidedAt: null });
    const cand = await readCandidate(harper, id);
    expect([cand.status, typeof cand.promotedRowId, typeof cand.promotedRowInstanceToken]).toEqual(["pending", "string", "string"]);
    recorded.set(id, cand.promotedRowId);
  }
  return recorded;
}

beforeAll(async () => {
  faultDir = mkdtempSync(join(tmpdir(), "flair-ap2714-fault-"));
  appDir = mkdtempSync(join(tmpdir(), "flair-ap2714-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(appDir, name), { recursive: true });
  }
  if (!existsSync(join(appDir, "dist", "resources", "AutoPromoteCandidates.js"))) {
    throw new Error("auto-promote-incomplete-2714: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(appDir, FAULT_MODULE_REL), FAULT_MODULE_SRC);
  symlinkSync(resolve("node_modules"), join(appDir, "node_modules"), "dir");
  harper = await startHarper({
    cwd: appDir,
    harperBinDir: process.cwd(),
    serverEnv: { FLAIR_TEST_PAUSE_DIR: faultDir, FLAIR_ENABLE_TEST_FAULT_INJECTION: "1" },
  });
  assertOwnInstance(harper);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (faultDir) rmSync(faultDir, { recursive: true, force: true });
  if (appDir) rmSync(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#2714 — a promotion that throws is reported from what the candidate reads back as (real Harper)", () => {
  const agent = mkAgent("ap2714-agent-a");
  const candidateId = "ap2714-cand-a";
  const claim = "The team ships the weekly release notes every Thursday afternoon.";
  let memoryId = "";

  it("(a) the update of a candidate that names an approved row throws before Harper's update: incomplete, not promoted; one stamped Memory row; candidate still pending", async () => {
    const recorded = (await seedRecorded(agent, { [candidateId]: claim })).get(candidateId);
    arm(UPDATE_FAIL, candidateId);

    const body = await sweep(harper, agent);

    expect(fired(UPDATE_FAIL, candidateId), "the injected candidate update fault fired").toBe(true);
    expect(body.promoted, "a promotion whose candidate update threw is not reported promoted").toEqual([]);
    expect(body.count).toBe(0);
    expect(body.considered).toBe(1);
    expect(body.skipped).toEqual([]);
    expect(body.unconfirmed, "the confirming read found the candidate pending").toEqual([]);
    expect(Array.isArray(body.incomplete)).toBe(true);
    expect(body.incomplete.length).toBe(1);
    const entry = body.incomplete[0];
    expect(Object.keys(entry).sort()).toEqual(["candidateId", "error", "memoryId"]);
    expect(entry.candidateId).toBe(candidateId);
    expect(entry.memoryId).toBe(recorded);
    expect(entry.error).toContain(FAULT_MESSAGE);
    memoryId = entry.memoryId;

    const rows = await rowsWithClaim(harper, agent.id, claim);
    expect(rows.length, "exactly one Memory row carries the claim").toBe(1);
    expect(rows[0].id).toBe(memoryId);
    expect(rows[0].promotionStatus, "the row keeps its approval").toBe("approved");
    expect(rows[0].promotedBy).toBe(MACHINE_REVIEWER_ADK_AUTO_PROMOTE);
    expect(rows[0].promotionContentHash).toBe(promotionContentHash(claim));

    const cand = await readCandidate(harper, candidateId);
    expect(cand.status, "the candidate stays pending").toBe("pending");
    expect(cand.promotedRowId, "the candidate still names the row").toBe(memoryId);
    expect(cand.promotedRowInstanceToken).toBe(rows[0].instanceToken);
  }, 120_000);

  it("(b) the next sweep, no fault, adopts the recorded row: candidate promoted, still one Memory row, reported promoted", async () => {
    expect(memoryId, "case (a) recorded the incomplete promotion's memory id").not.toBe("");
    expect(armed(UPDATE_FAIL, candidateId), "case (a) consumed the one-shot fault").toBe(false);
    rmSync(join(faultDir, `fired.${UPDATE_FAIL}.${candidateId}`), { force: true });

    const body = await sweep(harper, agent);

    expect(fired(UPDATE_FAIL, candidateId), "no fault in this sweep").toBe(false);
    expect(body.incomplete).toEqual([]);
    expect(body.unconfirmed).toEqual([]);
    expect(body.promoted, "the recorded row is adopted and reported promoted").toEqual([memoryId]);
    expect(body.count).toBe(1);
    expect(body.skipped).toEqual([]);

    const rows = await rowsWithClaim(harper, agent.id, claim);
    expect(rows.map((r) => r.id), "no second Memory row was written").toEqual([memoryId]);
    expect(rows[0].promotionStatus).toBe("approved");

    const cand = await readCandidate(harper, candidateId);
    expect(cand.status).toBe("promoted");
    expect(cand.target).toBe("memory");
    expect(cand.reviewerId).toBe(MACHINE_REVIEWER_ADK_AUTO_PROMOTE);
    expect(cand.promotedRowId).toBe(memoryId);
    expect(cand.decidedAt, "the candidate records when the verdict was stamped").toBe(rows[0].promotedAt);

    // A third sweep has nothing left to do.
    const again = await sweep(harper, agent);
    expect(again.considered).toBe(0);
    expect(again.promoted).toEqual([]);
    expect((await rowsWithClaim(harper, agent.id, claim)).length).toBe(1);
  }, 120_000);

  it("(c1) a promotion of a new row whose candidate update throws counts toward the cap", async () => {
    const capAgent = mkAgent("ap2714-agent-cap-writes");
    await seedAgent(harper, capAgent);
    const claims: Record<string, string> = {
      "ap2714-capw-1": "Deploy windows close at five in the afternoon on Fridays.",
      "ap2714-capw-2": "The on-call rotation hands over every Monday at nine.",
      "ap2714-capw-3": "Design reviews require two approvals before merge.",
    };
    for (const [id, text] of Object.entries(claims)) {
      await seedCandidate(harper, capAgent.id, id, text);
      arm(UPDATE_FAIL, id);
    }

    // limit 2, every candidate update throws: each Memory write attempt
    // counts, so the sweep stops after two candidates and leaves the third
    // untouched.
    const first = await sweep(harper, capAgent, { limit: 2 });
    expect(first.count).toBe(0);
    expect(first.promoted).toEqual([]);
    expect(first.incomplete).toEqual([]);
    expect(first.considered, "a new promotion whose candidate update throws counts toward the cap").toBe(2);
    expect(first.skipped.map((e: any) => e.reason)).toEqual(["memory_write_error", "memory_write_error"]);
    const attempted = first.skipped.map((e: any) => e.id as string);
    const untouched = Object.keys(claims).filter((id) => !attempted.includes(id));
    expect(untouched.length).toBe(1);
    expect(armed(UPDATE_FAIL, untouched[0]), "the third candidate was not attempted").toBe(true);
    expect(await memoryRowsForAgent(harper, capAgent.id), "a promotion that threw left no Memory row").toEqual([]);

    // Disarm the third; the next sweep promotes all three.
    rmSync(join(faultDir, `arm.${UPDATE_FAIL}.${untouched[0]}`), { force: true });
    const second = await sweep(harper, capAgent, { limit: 5 });
    expect(second.skipped).toEqual([]);
    expect(second.count).toBe(3);
    const rows = await memoryRowsForAgent(harper, capAgent.id);
    expect(rows.length, "no second row for any candidate").toBe(3);
    for (const [id, text] of Object.entries(claims)) {
      const cand = await readCandidate(harper, id);
      expect(cand.status, `${id} ends promoted`).toBe("promoted");
      expect(rows.find((r) => r.id === cand.promotedRowId)?.content, `${id} points at its own row`).toBe(text);
    }
  }, 180_000);

  it("(c2) an adoption counts toward the cap, though it writes no Memory row", async () => {
    const capAgent = mkAgent("ap2714-agent-cap-adopt");
    const claims: Record<string, string> = {
      "ap2714-capa-1": "Incident reviews are published within three working days.",
      "ap2714-capa-2": "Staging is refreshed from production every Sunday night.",
      "ap2714-capa-3": "Feature flags are removed one release after full rollout.",
    };
    const recorded = await seedRecorded(capAgent, claims);

    // Every candidate now has an adoptable recorded row: limit 1 adopts one.
    const second = await sweep(harper, capAgent, { limit: 1 });
    expect(second.considered, "the adoption counts toward the cap").toBe(1);
    expect(second.count).toBe(1);
    expect([...recorded.values()]).toContain(second.promoted[0]);

    const third = await sweep(harper, capAgent, { limit: 5 });
    expect(third.count).toBe(2);
    const rows = await memoryRowsForAgent(harper, capAgent.id);
    expect(rows.length, "adoptions write no row").toBe(3);
    for (const [cand, mem] of recorded) {
      const row = await readCandidate(harper, cand);
      expect(row.status, `${cand} ends promoted`).toBe("promoted");
      expect(row.promotedRowId, `${cand} keeps its recorded row`).toBe(mem);
    }
  }, 180_000);

  // (d) The adoption gate (recordedRowUse): the recorded row is adopted only
  // when it is still the row the sweep wrote — the sweeping agent's, the
  // recorded incarnation token, not archived, the candidate's claim, the
  // sweep's visibility, durability and tags — and carries this sweep's own
  // approval, bound to its current content and with a promotedAt. Each case
  // below breaks exactly one of those conditions on the row that a pending
  // candidate names, through the admin operations API (it bypasses the
  // resource layer, so an update leaves every other field, the incarnation
  // token included, unchanged), or deletes the row. The next sweep must not
  // adopt it: it writes and stamps its own row for the sweeping agent.
  const OTHER_CONTENT = "A different claim the recorded row now carries.";
  const tampers: { slug: string; what: string; fields?: (before: any) => Record<string, unknown>; remove?: true }[] = [
    { slug: "reviewer", what: "with another reviewer on its verdict", fields: () => ({ promotedBy: "someone-else" }) },
    { slug: "status", what: "with another status on its verdict", fields: () => ({ promotionStatus: "rejected" }) },
    { slug: "binding", what: "with a content hash that does not match its content", fields: () => ({ promotionContentHash: "0".repeat(64) }) },
    { slug: "promotedat", what: "with no promotedAt", fields: () => ({ promotedAt: null }) },
    { slug: "agentid", what: "with another agent as its owner", fields: () => ({ agentId: "ap2714-agent-gate-owner-b" }) },
    { slug: "token", what: "with another incarnation token", fields: () => ({ instanceToken: randomUUID() }) },
    { slug: "archived", what: "with archived set", fields: () => ({ archived: true }) },
    // The hash is rebound to the new content, so only the content check differs.
    { slug: "content", what: "with content other than the claim (hash rebound)", fields: () => ({ content: OTHER_CONTENT, promotionContentHash: promotionContentHash(OTHER_CONTENT) }) },
    { slug: "visibility", what: "with another visibility", fields: () => ({ visibility: "shared" }) },
    { slug: "durability", what: "with another durability", fields: () => ({ durability: "standard" }) },
    { slug: "tags", what: "with a promotion tag missing", fields: (before) => ({ tags: (before.tags as string[]).filter((t) => !t.startsWith("from:")) }) },
    { slug: "deleted", what: "that was deleted", remove: true },
  ];
  tampers.forEach((tamper, index) => {
    it(`(d) a recorded row ${tamper.what} is not adopted`, async () => {
      const gateAgent = mkAgent(`ap2714-agent-gate-${tamper.slug}`);
      const cid = `ap2714-gate-${tamper.slug}`;
      // Plain text: a claim the content-safety redaction rewrites would not be
      // stored as the claim, and the row would fail the content check anyway.
      const text = `Gate case number ${index + 1}: the archive job runs nightly at two.`;
      const recordedId = (await seedRecorded(gateAgent, { [cid]: text })).get(cid)!;
      const before = await readMemory(harper, recordedId);
      expect(before.agentId).toBe(gateAgent.id);
      expect(before.content, "the recorded row stores the claim unchanged").toBe(text);
      if (tamper.remove) {
        const res = await adminOp(harper, { operation: "delete", database: "flair", table: "Memory", hash_values: [recordedId] });
        expect(res.status, `tamper delete returned ${res.status}`).toBe(200);
        expect(await readMemory(harper, recordedId), "the recorded row is gone").toBeNull();
      } else {
        const fields = tamper.fields!(before);
        const res = await adminOp(harper, { operation: "update", database: "flair", table: "Memory", records: [{ id: recordedId, ...fields }] });
        expect(res.status, `tamper update returned ${res.status}`).toBe(200);
        const tampered = await readMemory(harper, recordedId);
        for (const [field, value] of Object.entries(fields)) expect(tampered[field] ?? null, field).toEqual(value);
        if (!("instanceToken" in fields)) {
          expect(tampered.instanceToken, "the tamper keeps the incarnation token").toBe(before.instanceToken);
        }
      }

      const second = await sweep(harper, gateAgent);
      expect(second.incomplete).toEqual([]);
      expect(second.unconfirmed).toEqual([]);
      expect(second.promoted.length).toBe(1);
      expect(second.promoted[0], "the tampered row is not adopted").not.toBe(recordedId);
      const fresh = await readMemory(harper, second.promoted[0]);
      expect(fresh.agentId, "the fresh row belongs to the sweeping agent").toBe(gateAgent.id);
      expect(fresh.content).toBe(text);
      expect(fresh.promotionStatus).toBe("approved");
      const others = (await rowsWithClaim(harper, gateAgent.id, text)).filter((r) => r.id !== recordedId);
      expect(others.map((r) => r.id), "the sweep wrote exactly one row of its own").toEqual([second.promoted[0]]);
      const cand = await readCandidate(harper, cid);
      expect(cand.status).toBe("promoted");
      expect([cand.promotedRowId, cand.promotedRowInstanceToken], "the candidate points at the fresh row, not the tampered one").toEqual([fresh.id, fresh.instanceToken]);
    }, 120_000);
  });

  it("(e) the promotion of a new row commits and then throws: the confirming read reports it promoted, and the next sweep promotes nothing", async () => {
    const commitAgent = mkAgent("ap2714-agent-commit-throw");
    await seedAgent(harper, commitAgent);
    const cid = "ap2714-commit-throw";
    const text = "Postmortems name a single owner for every follow-up action.";
    await seedCandidate(harper, commitAgent.id, cid, text);
    arm(COMMIT_THROW, cid);

    const body = await sweep(harper, commitAgent);

    expect(fired(COMMIT_THROW, cid), "the commit-then-throw fault fired").toBe(true);
    expect(body.incomplete, "a committed update is not reported incomplete").toEqual([]);
    expect(body.unconfirmed).toEqual([]);
    expect(body.skipped, "a committed promotion is not reported skipped").toEqual([]);
    expect(body.promoted.length).toBe(1);
    expect(body.count).toBe(1);
    const rows = await rowsWithClaim(harper, commitAgent.id, text);
    expect(rows.map((r) => [r.id, r.promotionStatus])).toEqual([[body.promoted[0], "approved"]]);
    const cand = await readCandidate(harper, cid);
    expect(cand.status).toBe("promoted");
    expect(cand.promotedRowId).toBe(body.promoted[0]);

    const again = await sweep(harper, commitAgent);
    expect([again.considered, again.promoted]).toEqual([0, []]);
    expect((await rowsWithClaim(harper, commitAgent.id, text)).map((r) => r.id), "no second Memory row was written").toEqual([body.promoted[0]]);
  }, 120_000);

  it("(f) the update throws and the confirming read fails: unconfirmed, not incomplete; the next sweep adopts", async () => {
    const readAgent = mkAgent("ap2714-agent-unreadable");
    const cid = "ap2714-unreadable";
    const text = "Customer escalations are acknowledged within one business hour.";
    const recordedId = (await seedRecorded(readAgent, { [cid]: text })).get(cid)!;
    arm(UPDATE_FAIL_UNREADABLE, cid);

    const body = await sweep(harper, readAgent);

    expect(fired(UPDATE_FAIL_UNREADABLE, cid)).toBe(true);
    expect(body.promoted).toEqual([]);
    expect(body.count).toBe(0);
    expect(body.incomplete, "an unreadable outcome is not reported pending").toEqual([]);
    expect(body.unconfirmed.length).toBe(1);
    const entry = body.unconfirmed[0];
    expect(entry.candidateId).toBe(cid);
    expect(entry.error).toContain(FAULT_MESSAGE);
    expect(entry.readBack).toBe(`read failed: ${READ_FAULT_MESSAGE}`);
    expect(entry.memoryId).toBe(recordedId);
    const rows = await rowsWithClaim(harper, readAgent.id, text);
    expect(rows.map((r) => r.id)).toEqual([entry.memoryId]);

    // The update threw before Harper's update, so the candidate is in fact
    // pending, and the next sweep adopts the recorded row.
    expect((await readCandidate(harper, cid)).status).toBe("pending");
    const next = await sweep(harper, readAgent);
    expect(next.promoted).toEqual([entry.memoryId]);
    expect((await rowsWithClaim(harper, readAgent.id, text)).length).toBe(1);
  }, 120_000);

  it("(g) an owner edit between the adoption's selection and its lock: the candidate is not marked promoted on the edited row", async () => {
    const editAgent = mkAgent("ap2714-agent-edit-first");
    const cid = "ap2714-edit-first";
    const text = "Quarterly planning starts in the second week of the quarter.";
    const recordedId = (await seedRecorded(editAgent, { [cid]: text })).get(cid)!;
    const EDITED = "Quarterly planning starts in the first week of the quarter.";

    const { response, competed, released, paused } = await withPaused(
      "auto-promote-adopt-selected",
      () => sweepResponse(harper, editAgent),
      async () => {
        const patch = await authSend(harper, editAgent, "PATCH", `/Memory/${recordedId}`, { content: EDITED });
        return { status: patch.status, text: (await patch.text()).slice(0, 300) };
      },
    );
    expect(paused, "the adoption did not pause after its selection").toBe(true);
    expect(released).toBe("go");
    expect(competed?.status, `the owner's edit was not applied: ${competed?.text}`).toBe(204);
    const edited = await readMemory(harper, recordedId);
    expect(edited.content).toBe(EDITED);
    expect(edited.promotionStatus ?? null, "the owner's content edit cleared the verdict").toBeNull();

    const text2 = await response.text();
    expect(response.status, text2.slice(0, 300)).toBe(200);
    const body = JSON.parse(text2);
    expect(body.promoted, "the edited row is not adopted").toEqual([]);
    expect(body.skipped).toEqual([{ id: cid, reason: "recorded_row_changed" }]);
    const cand = await readCandidate(harper, cid);
    expect(cand.status, "the candidate is not marked promoted pointing at the edited row").toBe("pending");
    expect(cand.promotedRowId).toBe(recordedId);

    // The next sweep no longer finds a qualifying recorded row and writes its own.
    const next = await sweep(harper, editAgent);
    expect(next.promoted.length).toBe(1);
    expect(next.promoted[0]).not.toBe(recordedId);
    const after = await readCandidate(harper, cid);
    expect(after.status).toBe("promoted");
    expect(after.promotedRowId).toBe(next.promoted[0]);
  }, 120_000);

  it("(h) an owner edit that arrives while the adoption holds the lock waits for it; after the reported promotion it clears the verdict on the adopted row", async () => {
    const editAgent = mkAgent("ap2714-agent-edit-after");
    const cid = "ap2714-edit-after";
    const text = "Release candidates soak in staging for forty-eight hours.";
    const recordedId = (await seedRecorded(editAgent, { [cid]: text })).get(cid)!;
    const EDITED = "Release candidates soak in staging for twenty-four hours.";

    let patchSettledWhilePaused = true;
    let patchPromise: Promise<Response> | undefined;
    const { response, released, paused } = await withPaused(
      "auto-promote-adopt-locked",
      () => sweepResponse(harper, editAgent),
      async () => {
        let settled = false;
        patchPromise = authSend(harper, editAgent, "PATCH", `/Memory/${recordedId}`, { content: EDITED });
        patchPromise.then(() => { settled = true; }, () => { settled = true; });
        // Well inside the owner verb's lock budget (memory-write-lock.ts).
        await new Promise((r) => setTimeout(r, 500));
        patchSettledWhilePaused = settled;
      },
    );
    expect(paused, "the adoption did not pause while holding the lock").toBe(true);
    expect(released).toBe("go");
    expect(patchSettledWhilePaused, "the owner's edit waits for the adoption's Memory lock").toBe(false);
    const patch = await patchPromise!;
    expect(patch.status, (await patch.clone().text()).slice(0, 300)).toBe(204);

    const body = JSON.parse(await response.text());
    expect(body.promoted, "the row qualified under the lock and was adopted").toEqual([recordedId]);
    const cand = await readCandidate(harper, cid);
    expect(cand.status).toBe("promoted");
    expect(cand.promotedRowId).toBe(recordedId);
    // The candidate update was reported promoted and the content-changing
    // edit committed after it: it cleared the verdict on the row the candidate
    // points to, as a content change to any promoted Memory does.
    const edited = await readMemory(harper, recordedId);
    expect(edited.content).toBe(EDITED);
    expect(edited.promotionStatus ?? null).toBeNull();
  }, 120_000);

  it("(i) the promotion of a new row throws after a different status was committed: unconfirmed, with that status in readBack, and no Memory row", async () => {
    const otherAgent = mkAgent("ap2714-agent-other-status");
    await seedAgent(harper, otherAgent);
    const cid = "ap2714-other-status";
    const text = "Vendor contracts are reviewed by legal before renewal.";
    await seedCandidate(harper, otherAgent.id, cid, text);
    arm(COMMIT_OTHER_THROW, cid);

    const body = await sweep(harper, otherAgent);

    expect(fired(COMMIT_OTHER_THROW, cid)).toBe(true);
    expect(body.promoted).toEqual([]);
    expect(body.count).toBe(0);
    expect(body.incomplete, "a candidate read back rejected is not reported pending").toEqual([]);
    expect(body.unconfirmed.length).toBe(1);
    const entry = body.unconfirmed[0];
    expect(entry.candidateId).toBe(cid);
    expect(entry.error).toContain(FAULT_MESSAGE);
    expect(await memoryRowsForAgent(harper, otherAgent.id), "the new row is not stored").toEqual([]);
    expect(entry.readBack).toBe(`status rejected, promotedRowId ${entry.memoryId}, reviewerId ${MACHINE_REVIEWER_ADK_AUTO_PROMOTE}`);
    expect((await readCandidate(harper, cid)).status).toBe("rejected");
  }, 120_000);

  it("(j) the stamp's confirmation read fails though the stamp committed: the candidate stays pending and the next sweep adopts the row", async () => {
    const stampAgent = mkAgent("ap2714-agent-stamp-unconfirmed");
    const cid = "ap2714-stamp-unconfirmed";
    const text = "Access reviews are completed before the quarter closes.";
    const recordedId = (await seedRecorded(stampAgent, { [cid]: text })).get(cid)!;
    await updateRow("Memory", { id: recordedId, promotionStatus: null, promotedBy: null, promotedAt: null, promotionContentHash: null });
    arm(STAMP_CONFIRM_FAIL, stampAgent.id);

    const first = await sweep(harper, stampAgent);

    expect(fired(STAMP_CONFIRM_FAIL, stampAgent.id), "the forced confirmation-read failure fired").toBe(true);
    expect(first.promoted, "an unconfirmed stamp is not reported promoted").toEqual([]);
    expect(first.count).toBe(0);
    expect(first.considered).toBe(1);
    expect(first.incomplete).toEqual([]);
    expect(first.unconfirmed).toEqual([]);
    expect(first.skipped).toEqual([{ id: cid, reason: "stamp_refused" }]);
    const rows = await rowsWithClaim(harper, stampAgent.id, text);
    expect(rows.length, "the stamp committed on one Memory row").toBe(1);
    const memoryId = rows[0].id as string;
    expect(memoryId).toBe(recordedId);
    expect(rows[0].promotionStatus, "the stamp landed although its read back failed").toBe("approved");
    expect(rows[0].promotedBy).toBe(MACHINE_REVIEWER_ADK_AUTO_PROMOTE);
    expect(rows[0].promotionContentHash).toBe(promotionContentHash(text));

    const pending = await readCandidate(harper, cid);
    expect(pending.status, "the candidate is left pending").toBe("pending");
    expect(pending.promotedRowId).toBe(memoryId);
    expect(pending.promotedRowInstanceToken).toBe(rows[0].instanceToken);

    const next = await sweep(harper, stampAgent);

    expect(next.skipped).toEqual([]);
    expect(next.incomplete).toEqual([]);
    expect(next.unconfirmed).toEqual([]);
    expect(next.promoted, "the next sweep adopts the committed stamped row").toEqual([memoryId]);
    expect(next.count).toBe(1);
    const after = await rowsWithClaim(harper, stampAgent.id, text);
    expect(after.map((r) => r.id), "no second Memory row was written").toEqual([memoryId]);
    const cand = await readCandidate(harper, cid);
    expect(cand.status).toBe("promoted");
    expect(cand.reviewerId).toBe(MACHINE_REVIEWER_ADK_AUTO_PROMOTE);
    expect(cand.promotedRowId).toBe(memoryId);
    expect(cand.decidedAt, "the candidate records the row's promotedAt").toBe(after[0].promotedAt);

    const again = await sweep(harper, stampAgent);
    expect(again.considered).toBe(0);
    expect((await rowsWithClaim(harper, stampAgent.id, text)).length).toBe(1);
  }, 120_000);

  it("(k) of four candidates one is rejected meanwhile and one throws: the other two are promoted, and the next sweep promotes the one that threw", async () => {
    const sweepAgent = mkAgent("ap2714-agent-four");
    await seedAgent(harper, sweepAgent);
    const ids = ["ap2714-four-1", "ap2714-four-2", "ap2714-four-3", "ap2714-four-4"];
    const text = (id: string) => `The claim of candidate ${id}.`;
    for (const id of ids) await seedCandidate(harper, sweepAgent.id, id, text(id));
    const [ok1, ok2, thrown, rejected] = ids;
    arm(UPDATE_FAIL, thrown);

    // Held while the sweep promotes its first candidate, whichever that is.
    const { response, competed, paused } = await withPaused(
      "promotion-stamp-manual",
      () => sweepResponse(harper, sweepAgent),
      async () => (await authSend(harper, sweepAgent, "PATCH", `/MemoryCandidate/${rejected}`, { status: "rejected", reviewerId: sweepAgent.id })).status,
    );
    expect([paused, competed, fired(UPDATE_FAIL, thrown)]).toEqual([true, 204, true]);
    const body = await response.json() as any;
    expect(body).toMatchObject({ count: 2, considered: 4, incomplete: [], unconfirmed: [] });
    expect(new Map(body.skipped.map((e: any) => [e.id, e.reason]))).toEqual(new Map([[thrown, "memory_write_error"], [rejected, "candidate_not_pending"]]));
    const stored = async () => (await memoryRowsForAgent(harper, sweepAgent.id)).map((r) => [r.id, r.content, r.promotionStatus]).sort();
    const promotedTo = async (id: string) => [(await readCandidate(harper, id)).promotedRowId, text(id), "approved"];
    expect(await stored()).toEqual([await promotedTo(ok1), await promotedTo(ok2)].sort());
    expect((await stored()).map(([id]) => id)).toEqual([...body.promoted].sort());
    for (const [id, status] of [[thrown, "pending"], [rejected, "rejected"]]) {
      const cand = await readCandidate(harper, id);
      expect([cand.status, cand.target ?? null, cand.promotedRowId ?? null], id).toEqual([status, null, null]);
    }

    const next = await sweep(harper, sweepAgent);
    expect(next).toMatchObject({ promoted: [expect.any(String)], skipped: [], considered: 1 });
    expect(await stored()).toEqual([await promotedTo(ok1), await promotedTo(ok2), await promotedTo(thrown)].sort());
  }, 120_000);
});
