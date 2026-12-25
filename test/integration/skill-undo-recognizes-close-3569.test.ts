/**
 * skill-undo-recognizes-close-3569.test.ts — a refused skill update or delete
 * takes back its close of the live version when another write changed or opened
 * that version around the close (flair#3569).
 *
 * The write is held at a pause point, before its commit (`skill-close-staged`) or
 * after it (`skill-update-confirm`, `skill-delete-confirm`), while the operations
 * API, which takes no write lock, changes the version. A write that changes a
 * single field makes Harper merge the close into the newer row; a full record
 * without an end date opens the version again. Each refused case that keeps the
 * version then reads back that version, all live versions, the successor, the
 * version records, their events and the host pointer.
 *
 * Real Harper; checks loopback URLs, excluded ports and a spawned PID.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";
import { startHarper, stopHarper, type HarperInstance, HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";

type Row = Record<string, any>;
const sfx = Date.now().toString(36);
const mkAgent = (id: string) => {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
};
const A = mkAgent(`undo-a-${sfx}`);
const B = mkAgent(`undo-b-${sfx}`);
const now = () => new Date().toISOString();

let harper: HarperInstance;
let pauseDir = "";

async function ops(operation: Row): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
    body: JSON.stringify({ database: "flair", ...operation }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

async function row(table: string, id: string): Promise<Row | null> {
  const [found] = await ops({ operation: "search_by_id", table, ids: [id], get_attributes: ["*"] });
  if (!found) return null;
  // Harper's own write time, not a field of the row.
  const { __updatedtime__: _t, ...fields } = found;
  return fields;
}

const rowsBy = (table: string, attribute: string, value: string): Promise<Row[]> =>
  ops({ operation: "search_by_value", table, search_attribute: attribute, search_value: value, get_attributes: ["*"] });

/** Another write of single fields: Harper stores it as a change, not as a full record. */
async function patch(id: string, fields: Row): Promise<void> {
  await ops({ operation: "update", table: "Memory", records: [{ id, ...fields }] });
}

const isLive = (r: Row) => r.archived !== true && !r.validTo;

async function call(method: string, id: string, body?: Row): Promise<{ status: number; error?: string; text: string }> {
  const path = `/Memory/${encodeURIComponent(id)}`;
  const signed = `${A.id}:${Date.now()}:${randomUUID()}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(`${signed}:${method}:${path}`), A.secretKey);
  const res = await fetch(harper.httpURL + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `TPS-Ed25519 ${signed}:${Buffer.from(sig).toString("base64")}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let error: string | undefined;
  try { error = JSON.parse(text)?.error; } catch { /* not a JSON body */ }
  return { status: res.status, error, text };
}

const skill = (id: string, content: string, extra: Row = {}): Row =>
  ({ id, agentId: A.id, content, trigger: `when to ${content}`, tags: ["skill"], durability: "persistent", ...extra });

async function appears(file: string, content?: string): Promise<boolean> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    if (existsSync(file) && (content === undefined || readFileSync(file, "utf8") === content)) return true;
  }
  return false;
}

/** Run `write`, held once at each of `points` in turn while `compete` runs. */
async function held<T>(points: string[], write: () => Promise<T>, compete: (index: number) => Promise<void>): Promise<T> {
  for (const point of points) {
    for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
    writeFileSync(join(pauseDir, `arm.${point}`), "");
  }
  const pending = write();
  try {
    for (const [index, point] of points.entries()) {
      expect(await appears(join(pauseDir, `paused.${point}`)), `never held at ${point}`).toBe(true);
      await compete(index);
      writeFileSync(join(pauseDir, `go.${point}`), "");
      expect(await appears(join(pauseDir, `released.${point}`), "go"), point).toBe(true);
    }
    return await pending;
  } finally {
    for (const point of points) {
      writeFileSync(join(pauseDir, `go.${point}`), "");
      rmSync(join(pauseDir, `arm.${point}`), { force: true });
    }
    await pending.catch(() => {});
  }
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3569-pause-"));
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  await ops({
    operation: "upsert", table: "Agent",
    records: [A, B].map((agent) => ({ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: now() })),
  });
  await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
  await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

let seq = 0;

/** A stored skill with a host pointer, and the write under test on it. */
async function stage(verb: "update" | "delete") {
  const id = `undo-${verb}-${sfx}-${++seq}`;
  const successorId = `${id}-next`;
  const created = await call("PUT", id, skill(id, "v1", { hostSource: { v: 1, host: "openclaw", kind: "run", id: "undo-3569" }, hostSourceScope: "record" }));
  expect(created.status, created.text.slice(0, 300)).toBeLessThan(300);
  const original = (await row("Memory", id))!;
  const pointer = await row("MemoryHostSource", id);
  expect(pointer, "the skill has no host pointer").not.toBeNull();
  expect(isLive(original)).toBe(true);
  // The close sets `updatedAt` too: in a later millisecond it differs from the original's.
  for (let step = 0; step < 500 && now() <= original.updatedAt; step++) await new Promise((r) => setTimeout(r, 2));
  expect(now() > original.updatedAt, "the clock did not pass the skill's updatedAt").toBe(true);
  return {
    id, successorId, original, pointer,
    write: () => verb === "update" ? call("PUT", successorId, skill(successorId, "v2", { supersedes: id })) : call("DELETE", id),
    /** Nothing of the refused write is left, and the version is `expected` (live unless `live` says otherwise). */
    expectUndone: async (expected: Row, live = [id]) => {
      const state = {
        version: await row("Memory", id),
        live: (await rowsBy("Memory", "skillSubjectId", id)).filter(isLive).map((r) => r.id),
        successor: await row("Memory", successorId),
        records: (await rowsBy("InstructionVersion", "subjectId", id)).map((v) => v.kind),
        events: (await rowsBy("OrgEvent", "kind", "skill.changed")).filter((e) => JSON.parse(e.detail).subjectId === id).length,
        pointer: await row("MemoryHostSource", id),
      };
      expect(state).toEqual({ version: expected, live, successor: null, records: ["create"], events: 1, pointer });
    },
  };
}

const afterCommit = { update: "skill-update-confirm", delete: "skill-delete-confirm" };
const retries = (verb: string) => ["first", "second", "third"].map((n) => `skill-${verb}-retry-${n}`);
const singleFields = { agentId: B.id, contentHash: "another-hash", instanceToken: "another-token" };

for (const verb of ["update", "delete"] as const) {
  describe(`a refused skill ${verb} leaves the version live as the other write left it (#3569)`, () => {
    for (const [when, point] of [["before", "skill-close-staged"], ["after", afterCommit[verb]]] as const) {
      for (const [field, value] of Object.entries(singleFields)) {
        // Before the commit the write runs again over a changed hash (flair#3524), the case below.
        if (when === "before" && field === "contentHash") continue;
        it(`another write changes only ${field} ${when} the commit`, async () => {
          const s = await stage(verb);
          const answer = await held([point], s.write, () => patch(s.id, { [field]: value }));
          await s.expectUndone({ ...s.original, [field]: value });
          expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
        }, 60_000);
      }
    }

    it(`another write changes only contentHash before the commit: the ${verb} closes the changed version`, async () => {
      const s = await stage(verb);
      const answer = await held(["skill-close-staged"], s.write, () => patch(s.id, { contentHash: "another-hash" }));
      expect(answer.status, answer.text.slice(0, 300)).toBe(200);
      expect(await row("Memory", s.id)).toMatchObject({ contentHash: "another-hash", validTo: expect.any(String) });
      expect((await rowsBy("Memory", "skillSubjectId", s.id)).filter(isLive).map((r) => r.id)).toEqual(verb === "update" ? [s.successorId] : []);
      expect((await rowsBy("InstructionVersion", "subjectId", s.id)).map((v) => v.kind).sort()).toEqual(["create", verb]);
    }, 60_000);

    it("another write changes the version before the commit, so that the write runs again, and a second one changes its owner after that run's commit (#3524)", async () => {
      const s = await stage(verb);
      const answer = await held(["skill-close-staged", afterCommit[verb]], s.write, (index) => patch(s.id, index === 0 ? { subject: "theirs" } : { agentId: B.id }));
      await s.expectUndone({ ...s.original, subject: "theirs", agentId: B.id });
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write changes the version and its updatedAt after the commit", async () => {
      const s = await stage(verb);
      // The close sets `updatedAt` too: the other write's value stays.
      const theirs = { agentId: B.id, content: "theirs", updatedAt: "2030-01-01T00:00:00.000Z" };
      const answer = await held([afterCommit[verb]], s.write, () => patch(s.id, theirs));
      await s.expectUndone({ ...s.original, ...theirs });
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write opens the version again after the commit and a second one changes it before the repeated close commits", async () => {
      const s = await stage(verb);
      const replaced = { ...s.original, content: "theirs", updatedAt: now() };
      const answer = await held([afterCommit[verb], retries(verb)[0]], s.write, async (index) => {
        if (index === 0) await ops({ operation: "put", table: "Memory", records: [replaced] });
        else await patch(s.id, { agentId: B.id });
      });
      await s.expectUndone({ ...replaced, agentId: B.id });
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write opens the version again with single fields after the commit", async () => {
      const s = await stage(verb);
      let theirs: Row | null = null;
      const answer = await held([afterCommit[verb]], s.write, async () => {
        await patch(s.id, { validTo: null, agentId: B.id });
        theirs = await row("Memory", s.id);
      });
      // Nothing of the version is written again, not even the `updatedAt` the close left there.
      expect(theirs!.updatedAt).not.toBe(s.original.updatedAt);
      await s.expectUndone(theirs!);
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write closes the version with another end date after the commit", async () => {
      const s = await stage(verb);
      let theirs: Row | null = null;
      const answer = await held([afterCommit[verb]], s.write, async () => {
        await patch(s.id, { validTo: "2030-01-01T00:00:00.000Z", agentId: B.id });
        theirs = await row("Memory", s.id);
      });
      expect(theirs!.updatedAt).not.toBe(s.original.updatedAt);
      await s.expectUndone(theirs!, []);
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write opens the version with a single field while the undo is under way", async () => {
      const s = await stage(verb);
      let theirs: Row | null = null;
      const answer = await held([afterCommit[verb], "skill-journal-close-rollback-staged"], s.write, async (index) => {
        await patch(s.id, index === 0 ? { agentId: B.id } : { validTo: null });
        theirs = await row("Memory", s.id);
      });
      // The undo already staged its write: it would put `updatedAt` back beside the newer change.
      expect(theirs!.updatedAt).not.toBe(s.original.updatedAt);
      await s.expectUndone(theirs!);
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    for (const when of ["staged", "committed"]) {
      it(`another write replaces the version while the undo is under way (${when})`, async () => {
        const s = await stage(verb);
        const theirs = { ...s.original, content: "theirs", updatedAt: now() };
        const answer = await held([afterCommit[verb], `skill-journal-close-rollback-${when}`], s.write, async (index) => {
          if (index === 0) await patch(s.id, { agentId: B.id });
          else await ops({ operation: "put", table: "Memory", records: [theirs] });
        });
        await s.expectUndone(theirs);
        expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
      }, 60_000);
    }

    it("another write changes a single field while the undo is under way", async () => {
      const s = await stage(verb);
      const answer = await held([afterCommit[verb], "skill-journal-close-rollback-staged"], s.write,
        (index) => patch(s.id, index === 0 ? { agentId: B.id } : { content: "theirs" }));
      await s.expectUndone({ ...s.original, agentId: B.id, content: "theirs" });
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write replaces the version and opens it again after the commit", async () => {
      const s = await stage(verb);
      const theirs = { ...s.original, content: "theirs", instanceToken: "another-token", updatedAt: now() };
      const answer = await held([afterCommit[verb]], s.write, async () => {
        await ops({ operation: "put", table: "Memory", records: [theirs] });
      });
      await s.expectUndone(theirs);
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, "stored_row_changed"]);
    }, 60_000);

    it("another write opens the version again after the commit and after every repeated close", async () => {
      const s = await stage(verb);
      let theirs: Row = {};
      const answer = await held([afterCommit[verb], ...retries(verb)], s.write, async (index) => {
        theirs = { ...s.original, content: `theirs-${index}`, updatedAt: now() };
        await ops({ operation: "put", table: "Memory", records: [theirs] });
      });
      await s.expectUndone(theirs);
      expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([409, `skill_${verb}_not_closed`]);
    }, 60_000);

    it("CONTROL: another write opens the version again once, and the repeated close holds", async () => {
      const s = await stage(verb);
      const answer = await held([afterCommit[verb]], s.write, async () => {
        await ops({ operation: "put", table: "Memory", records: [{ ...s.original, content: "theirs", updatedAt: now() }] });
      });
      expect(answer.status, answer.text.slice(0, 300)).toBe(200);
      const version = await row("Memory", s.id);
      expect(version?.content).toBe("theirs");
      expect(typeof version?.validTo).toBe("string");
      expect((await rowsBy("Memory", "skillSubjectId", s.id)).filter(isLive).map((r) => r.id)).toEqual(verb === "update" ? [s.successorId] : []);
      expect((await rowsBy("InstructionVersion", "subjectId", s.id)).map((v) => v.kind).sort()).toEqual(["create", verb]);
    }, 60_000);

    it("CONTROL: without another write the version is closed", async () => {
      const s = await stage(verb);
      const answer = await s.write();
      expect(answer.status, answer.text.slice(0, 300)).toBe(200);
      expect(typeof (await row("Memory", s.id))?.validTo).toBe("string");
      expect((await rowsBy("Memory", "skillSubjectId", s.id)).filter(isLive).map((r) => r.id)).toEqual(verb === "update" ? [s.successorId] : []);
      expect(await row("MemoryHostSource", s.id)).toBeNull();
    }, 60_000);
  });
}

/** The version is opened again after the commit; before the repeated close commits it gets `fields`, and the successor another hash. */
const bothBeforeRepeatedClose = (s: Awaited<ReturnType<typeof stage>>, fields: Row) => held([afterCommit.update, retries("update")[0]], s.write, async (index) => {
  if (index === 0) await ops({ operation: "put", table: "Memory", records: [{ ...s.original, content: "theirs", updatedAt: now() }] });
  else await ops({ operation: "update", table: "Memory", records: [{ id: s.id, ...fields }, { id: s.successorId, contentHash: "another-hash" }] });
});

describe("a refused skill update whose successor stays keeps the version closed: one live version (#3569)", () => {
  const both = (s: { id: string; successorId: string }) => ops({
    operation: "update", table: "Memory", records: [s.id, s.successorId].map((id) => ({ id, contentHash: "another-hash" })),
  });
  /** Only the successor is live, and the skill can still be written. */
  async function expectSuccessorOnly(s: { id: string; successorId: string }, answer: { status: number; error?: string; text: string }) {
    expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([500, "skill_update_compensation_failed"]);
    expect((await rowsBy("Memory", "skillSubjectId", s.id)).filter(isLive).map((r) => r.id)).toEqual([s.successorId]);
    const later = `${s.id}-later`;
    const next = await call("PUT", later, skill(later, "v3", { supersedes: s.successorId }));
    expect(next.status, next.text.slice(0, 300)).toBe(200);
  }

  it("another write changes both rows after the commit", async () => {
    const s = await stage("update");
    await expectSuccessorOnly(s, await held([afterCommit.update], s.write, () => both(s)));
  }, 60_000);

  it("another write changes both rows before the repeated close commits", async () => {
    const s = await stage("update");
    await expectSuccessorOnly(s, await bothBeforeRepeatedClose(s, { summary: "theirs" }));
    expect(await row("Memory", s.id)).toMatchObject({ content: "theirs", summary: "theirs" });
  }, 60_000);

  it("another write puts the successor back while the version is opened again", async () => {
    const s = await stage("update");
    let successor: Row | null = null;
    await expectSuccessorOnly(s, await held([afterCommit.update, "skill-journal-close-rollback-staged"], s.write, async (index) => {
      if (index === 0) {
        successor = await row("Memory", s.successorId);
        await patch(s.id, { agentId: B.id });
      // Without a vector: an index change of both rows can make Harper repeat the commit, and the check with it.
      } else await ops({ operation: "put", table: "Memory", records: [{ ...successor!, embedding: null }] });
    }));
  }, 60_000);
});

it("a refused skill update leaves both versions live when another write opened the closed one and then gave both another hash; the answer names the failed undo (#3524)", async () => {
  const s = await stage("update");
  const answer = await bothBeforeRepeatedClose(s, { contentHash: "another-hash" });
  expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([500, "skill_update_compensation_failed"]);
  expect(await row("Memory", s.id)).toMatchObject({ content: "theirs", contentHash: "another-hash" });
  expect((await rowsBy("Memory", "skillSubjectId", s.id)).filter(isLive).map((r) => r.id).sort()).toEqual([s.id, s.successorId]);
}, 60_000);

it("a skill delete whose version is removed during the undo says that the undo is not confirmed (#3569)", async () => {
  const s = await stage("delete");
  const answer = await held([afterCommit.delete, "skill-journal-close-rollback-staged"], s.write, async (index) => {
    if (index === 0) await patch(s.id, { agentId: B.id });
    else await ops({ operation: "delete", table: "Memory", ids: [s.id] });
  });
  expect([answer.status, answer.error], answer.text.slice(0, 300)).toEqual([500, "skill_delete_compensation_failed"]);
  // Neither the version nor a pointer to it comes back.
  expect([await row("Memory", s.id), await row("MemoryHostSource", s.id)]).toEqual([null, null]);
}, 60_000);
