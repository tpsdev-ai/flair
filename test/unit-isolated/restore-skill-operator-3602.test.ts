/**
 * restore-skill-operator-3602.test.ts — flair#3602: what `POST /RestoreSkill` checks before it decides what to write.
 * Who may use it: a request over HTTP is stopped by `allowCreate` before that
 * (test/integration/restore-skill-3602.test.ts); a call inside the process goes straight to `post`. That the rows are
 * one skill, and at which time.
 */
import { expect, mock, setSystemTime, test } from "bun:test";

let context: Record<string, unknown> = {};
/** Runs when an agent is looked up; the first lookup of a call is that of the caller. */
let onLookup = () => {};
mock.module("harper", () => ({
  server: { http: () => {}, getUser: async () => null },
  databases: { flair: {
    Agent: { get: async () => { onLookup(); return null; }, search: async () => [] },
    Memory: { name: "Memory", attributes: [], prototype: { validate() {} }, get: async () => null, search: () => [] },
  } },
  Resource: class { getContext() { return context; } },
}));
const { RestoreSkill } = await import("../../resources/RestoreSkill.ts");

const signedIn = (authorization: string, admin = true) => ({ request: { tpsAgent: "root", tpsAgentIsAdmin: admin, headers: new Headers({ authorization }) } });
/** Whether a request is let in, and the answer of `post` to a body without versions: 400 from the check after this one. */
async function use(who: Record<string, unknown>): Promise<[boolean, number]> {
  context = who;
  const resource = new RestoreSkill() as any;
  return [await resource.allowCreate(), (await resource.post({ versions: [] })).status];
}

const version = (n: number, extra: Record<string, unknown> = {}) =>
  ({ id: `v${n}`, agentId: "root", skillSubjectId: "v1", content: `Text ${n}.`, tags: ["skill"], durability: "persistent", metadata: '{"name":"tidy","description":"d"}', ...extra });
const check = async (...versions: unknown[]) => {
  const answer = await (new RestoreSkill() as any).post({ versions, check: true, operatorOwned: true });
  return [answer.status, await answer.json()];
};

test("only a Basic administrator gets past the first check of post", async () => {
  expect(await use(signedIn("Basic xyz"))).toEqual([true, 400]);
  expect(await use(signedIn("Basic xyz", false))).toEqual([false, 403]);
  expect(await use(signedIn("TPS-Ed25519 root:1:n:sig"))).toEqual([false, 403]);
  expect(await use(signedIn("Bearer token"))).toEqual([false, 403]);
  expect(await use({ request: { headers: new Headers() } })).toEqual([false, 403]);
});

test("a deliberate call from inside the server is refused too", async () => {
  expect(await use({ __flairInternal: true })).toEqual([false, 403]);
});

test("rows that are not one skill are refused before it is decided what to write", async () => {
  context = signedIn("Basic xyz");
  const [first, second] = [version(1, { validTo: "2025-05-02T08:00:00.000Z" }), version(2, { supersedes: "v1" })];
  // Each supersedes the other.
  expect(await check(second, { ...first, supersedes: "v2" })).toEqual([400, { error: "invalid_archived_skill", id: "v2", field: "supersedes" }]);
  expect(await check(second, first)).toMatchObject([200, { outcome: "stored", written: ["v1", "v2"] }]);
});

test("a version that expires while the caller is looked up counts as open", async () => {
  context = signedIn("Basic xyz");
  const expiresAt = Date.now() + 60_000;
  onLookup = () => setSystemTime(expiresAt + 1);
  try {
    expect(await check(version(1, { expiresAt: new Date(expiresAt).toISOString(), entities: ["no entity"] }))).toMatchObject([400, { error: "invalid_entities", id: "v1" }]);
    expect(Date.now()).toBeGreaterThan(expiresAt);
  } finally {
    onLookup = () => {};
    setSystemTime();
  }
});
