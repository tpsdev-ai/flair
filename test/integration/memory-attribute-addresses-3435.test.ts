/**
 * memory-attribute-addresses-3435.test.ts — flair#3435, real Harper.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf, insertMemoryRows } from "../helpers/own-harper-instance";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { signBodyFresh } from "../../resources/federation-crypto.js";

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
async function signed(agent: TestAgent, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(agent, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function adminHttp(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: basicAuthOf(harper), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function adminOp(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(harper) },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  expect(res.status, `${op.operation}: ${text.slice(0, 200)}`).toBe(200);
  return text.length > 0 ? JSON.parse(text) : undefined;
}
async function seedAgent(agent: TestAgent): Promise<void> {
  await adminOp({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
  });
}
async function seedGrant(ownerId: string, granteeId: string, scope: string): Promise<void> {
  await adminOp({
    operation: "insert", database: "flair", table: "MemoryGrant",
    records: [{ id: `${ownerId}:${granteeId}:${scope}`, ownerId, granteeId, scope, createdAt: new Date().toISOString() }],
  });
}
/** Stored with a current embedding stamp: the server's background job embeds a row without one, at any time. */
async function rawRow(id: string, agentId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await insertMemoryRows(harper, [{
    id, agentId, content: `RAW ${id}`, contentHash: id, visibility: "shared", archived: false,
    instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z",
    embedding: Array(768).fill(0.1), embeddingModel: getModelId(), ...extra,
  }]);
}
/** The rows stored under the given ids, read back with every attribute. */
async function readRows(ids: string[]): Promise<Map<string, any>> {
  const rows = await adminOp({
    operation: "search_by_hash", database: "flair", table: "Memory", hash_values: ids, get_attributes: ["*"],
  }) as any[];
  return new Map(rows.map((row) => [String(row.id), row]));
}
async function refusal(res: Response): Promise<{ status: number; body: any }> {
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
/** The instruction versions stored under one skill subject id. */
async function versionsOf(subjectId: string): Promise<any[]> {
  const rows = await adminOp({
    operation: "search_by_value", database: "flair", table: "InstructionVersion",
    search_attribute: "subjectId", search_value: subjectId, get_attributes: ["*"],
  }) as any[];
  return rows.sort((a, b) => Number(a.version) - Number(b.version));
}

let harper: HarperInstance;
const owner = mkAgent("maa-owner");
const other = mkAgent("maa-other");
const skillOwner = mkAgent("maa-skill-owner");
const peerKeys = nacl.sign.keyPair();
const PEER = "maa-fed-peer";

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  await seedAgent(owner);
  await seedAgent(other);
  await seedAgent(skillOwner);
  await seedGrant(owner.id, other.id, "write");
  await adminOp({
    operation: "upsert", database: "flair", table: "Peer",
    records: [{ id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: new Date().toISOString() }],
  });
  await rawRow("maa-sup-base", owner.id);
  await rawRow("maa-literal-pct", owner.id);
  await rawRow("maa-grant-base", owner.id);
  await rawRow("maa-skill-base", skillOwner.id);
}, 240_000);

afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

describe("flair#3435 — ids that address a declared attribute are refused", () => {
  it("collection POST with a dotted body id is refused, and a plain control is created", async () => {
    const bad = await refusal(await signed(owner, "POST", "/Memory", { id: "maa-post-bad.meta", agentId: owner.id, content: "dotted collection body long enough for the gate" }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    // The message names the field and never the submitted value.
    expect(bad.body.message).toContain("id");
    expect(bad.body.message).not.toContain("maa-post-bad.meta");
    expect((await readRows(["maa-post-bad.meta", "maa-post-bad"])).size).toBe(0);

    const good = await signed(owner, "POST", "/Memory", { id: "maa-post-good", agentId: owner.id, content: "plain control body long enough for the gate" });
    expect([200, 201]).toContain(good.status);
    expect((await readRows(["maa-post-good"])).get("maa-post-good")?.id).toBe("maa-post-good");
  }, 30_000);

  it("addressed POST whose body id matches the plain base is refused and every base field is unchanged", async () => {
    await rawRow("maa-post-base", owner.id);
    const before = (await readRows(["maa-post-base"])).get("maa-post-base");
    expect(before?.id).toBe("maa-post-base");
    const res = await refusal(await signed(owner, "POST", "/Memory/maa-post-base.meta", {
      id: "maa-post-base", agentId: owner.id, content: "addressed plain body id long enough for the gate",
    }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect(res.body.message).toContain("id");
    expect(res.body.message).not.toContain("maa-post-base.meta");
    const after = (await readRows(["maa-post-base", "maa-post-base.meta"])).get("maa-post-base");
    expect(after).toEqual(before);
    expect((await readRows(["maa-post-base.meta"])).has("maa-post-base.meta")).toBe(false);
  }, 30_000);

  it("addressed PUT and PATCH of an existing base and PUT of a missing base are refused; an addressed POST whose body id is the dotted id is a body-id mismatch", async () => {
    await rawRow("maa-put-base", owner.id);
    for (const [method, path, payload, code] of [
      // An addressed POST whose body id is the dotted text is a body-id
      // mismatch first (403); the earlier refusal keeps its code.
      ["POST", "/Memory/maa-put-base.meta", { id: "maa-put-base.meta", agentId: owner.id, content: "post addressed dotted long enough for the gate" }, "write_id_not_addressed"],
      ["PUT", "/Memory/maa-put-base%2Emeta", { content: "put addressed dotted long enough for the gate" }, "memory_id_attribute_suffix"],
      ["PUT", "/Memory/maa-missing-base.meta", { content: "missing base dotted long enough for the gate", agentId: owner.id }, "memory_id_attribute_suffix"],
      ["PATCH", "/Memory/maa-put-base.meta", { content: "patch addressed dotted" }, "memory_id_attribute_suffix"],
    ] as const) {
      const { status, body } = await refusal(await signed(owner, method, path, payload));
      expect(body.error, `${method} ${path}`).toBe(code);
      expect([400, 403], `${method} ${path}`).toContain(status);
    }
    const rows = await readRows(["maa-put-base", "maa-missing-base"]);
    expect(rows.get("maa-put-base")?.content).toBe("RAW maa-put-base");
    expect(rows.get("maa-put-base")?.supersedes).toBeUndefined();
    expect(rows.has("maa-missing-base")).toBe(false);
  }, 60_000);

  it("a re-embed PATCH and an admin _reindex PUT are refused and change no row, including no `.meta` row", async () => {
    await rawRow("maa-reembed", owner.id);
    const before = (await readRows(["maa-reembed"])).get("maa-reembed");
    expect(before?.id).toBe("maa-reembed");
    const reembed = await refusal(await signed(owner, "PATCH", "/Memory/maa-reembed.meta", { embedding: null, embeddingModel: null }));
    expect(reembed.status).toBe(400);
    expect(reembed.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-reembed"])).get("maa-reembed")).toEqual(before);

    const reindex = await refusal(await adminHttp("PUT", "/Memory/maa-reembed.meta", { id: "maa-reembed.meta", _reindex: true }));
    expect(reindex.status).toBe(400);
    expect(reindex.body.error).toBe("memory_id_attribute_suffix");
    const after = await readRows(["maa-reembed", "maa-reembed.meta"]);
    expect(after.get("maa-reembed")).toEqual(before);
    expect(after.has("maa-reembed.meta")).toBe(false);
  }, 30_000);

  it("an admin collection PUT with a bad LATE element writes no element", async () => {
    const res = await adminHttp("PUT", "/Memory", [
      { id: "maa-batch-good", agentId: owner.id, content: "batch first element long enough for the gate" },
      { id: "maa-batch-bad.meta", agentId: owner.id, content: "batch late element long enough for the gate" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-batch-good", "maa-batch-bad.meta"])).size).toBe(0);
  }, 30_000);

  it("a batch whose late element id ends in .content gets the content-suffix code and writes no element", async () => {
    const res = await adminHttp("PUT", "/Memory", [
      { id: "maa-batch-content-good", agentId: owner.id, content: "batch first element long enough for the gate" },
      { id: "maa-batch-content.content", agentId: owner.id, content: "batch late element long enough for the gate" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_content_suffix");
    expect((await readRows(["maa-batch-content-good", "maa-batch-content.content"])).size).toBe(0);
  }, 30_000);

  it("an admin trailing-slash collection PUT with a late supersedes attribute writes no element", async () => {
    const res = await adminHttp("PUT", "/Memory/", [
      { id: "maa-slash-sup-good", agentId: owner.id, content: "trailing-slash batch first element long enough for the gate" },
      { id: "maa-slash-sup-bad", agentId: owner.id, content: "trailing-slash batch late element long enough for the gate", supersedes: "maa-slash-sup-good.meta" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
    expect(body.message).toContain("supersedes");
    expect(body.message).not.toContain("maa-slash-sup-good.meta");
    expect((await readRows(["maa-slash-sup-good", "maa-slash-sup-bad"])).size).toBe(0);
  }, 30_000);

  it("bare admin PUT with a late attribute reference writes neither row", async () => {
    const res = await adminHttp("PUT", "/Memory", [
      { id: "maa-bare-sup-good", agentId: owner.id, content: "bare batch first element long enough for the gate" },
      { id: "maa-bare-sup-bad", agentId: owner.id, content: "bare batch late element long enough for the gate", supersedes: "maa-bare-sup-good.meta" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
    expect(body.message).toContain("supersedes");
    expect((await readRows(["maa-bare-sup-good", "maa-bare-sup-bad"])).size).toBe(0);
  }, 30_000);

  it("an admin trailing-slash collection PUT with a late attribute id writes no element", async () => {
    const res = await adminHttp("PUT", "/Memory/", [
      { id: "maa-slash-id-good", agentId: owner.id, content: "trailing-slash batch first element long enough for the gate" },
      { id: "maa-slash-id-bad.meta", agentId: owner.id, content: "trailing-slash batch late element long enough for the gate" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-slash-id-good", "maa-slash-id-bad.meta"])).size).toBe(0);
  }, 30_000);

  it("an admin trailing-slash collection PUT with a late .content id writes no element", async () => {
    const res = await adminHttp("PUT", "/Memory/", [
      { id: "maa-slash-content-good", agentId: owner.id, content: "trailing-slash batch first element long enough for the gate" },
      { id: "maa-slash-content.content", agentId: owner.id, content: "trailing-slash batch late element long enough for the gate" },
    ]);
    const { status, body } = await refusal(res);
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_content_suffix");
    expect((await readRows(["maa-slash-content-good", "maa-slash-content.content"])).size).toBe(0);
  }, 30_000);
});

describe("flair#3435 — delete refuses an addressed attribute for owner and Basic admin", () => {
  it("owner DELETE of `.meta` is refused; `.content` keeps its own code; plain control deletes", async () => {
    await rawRow("maa-del", owner.id);
    const attr = await refusal(await signed(owner, "DELETE", "/Memory/maa-del.meta"));
    expect(attr.status).toBe(400);
    expect(attr.body.error).toBe("memory_id_attribute_suffix");

    const content = await refusal(await signed(owner, "DELETE", "/Memory/maa-del.content"));
    expect(content.status).toBe(400);
    expect(content.body.error).toBe("memory_id_content_suffix");

    const control = await signed(owner, "DELETE", "/Memory/maa-del");
    expect([200, 204]).toContain(control.status);
    expect((await readRows(["maa-del"])).has("maa-del")).toBe(false);
  }, 30_000);

  it("Basic-admin DELETE of an encoded attribute suffix is refused and every field of the row is unchanged", async () => {
    await rawRow("maa-del-admin", owner.id);
    const before = (await readRows(["maa-del-admin"])).get("maa-del-admin");
    expect(before?.id).toBe("maa-del-admin");
    const res = await refusal(await adminHttp("DELETE", "/Memory/maa-del-admin%2Emeta"));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-del-admin"])).get("maa-del-admin")).toEqual(before);
  }, 30_000);

  it("attribute writes and deletes leave every field of the base intact, then a plain DELETE removes it", async () => {
    await rawRow("maa-intact", owner.id);
    const before = (await readRows(["maa-intact"])).get("maa-intact");
    expect(before?.id).toBe("maa-intact");

    const cases = [
      ["POST", "/Memory/maa-intact.meta", { id: "maa-intact.meta", agentId: owner.id, content: "addressed post long enough for the gate" }, 403],
      ["PUT", "/Memory/maa-intact.meta", { content: "addressed put long enough for the gate" }, 400],
      ["PATCH", "/Memory/maa-intact.meta", { content: "addressed patch long enough for the gate" }, 400],
      ["DELETE", "/Memory/maa-intact.meta", undefined, 400],
    ] as const;
    for (const [method, path, payload, status] of cases) {
      const { status: got, body } = await refusal(await signed(owner, method, path, payload));
      expect(got, `${method} ${path}`).toBe(status);
      expect(body.error, `${method} ${path}`).toBe(method === "POST" ? "write_id_not_addressed" : "memory_id_attribute_suffix");
      expect((await readRows(["maa-intact"])).get("maa-intact"), `${method} ${path}`).toEqual(before);
    }

    const adminDelete = await refusal(await adminHttp("DELETE", "/Memory/maa-intact%2Emeta"));
    expect(adminDelete.status).toBe(400);
    expect(adminDelete.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-intact"])).get("maa-intact")).toEqual(before);

    const control = await signed(owner, "DELETE", "/Memory/maa-intact");
    expect([200, 204]).toContain(control.status);
    expect((await readRows(["maa-intact"])).has("maa-intact")).toBe(false);
  }, 60_000);
});

describe("flair#3435 — supersession references that address an attribute create nothing and close neither key", () => {
  it("refused supersession creates no successor and changes no field of any row it read", async () => {
    await rawRow("maa-literal-pct%2Emeta", owner.id);
    const before = await readRows(["maa-sup-base", "maa-literal-pct", "maa-literal-pct%2Emeta"]);
    expect(before.size).toBe(3);
    for (const [id, row] of before) expect(row?.id, `${id} missing before the request`).toBe(id);
    const successors: string[] = [];
    for (const reference of ["maa-sup-base.meta", "maa-literal-pct%252Emeta"]) {
      const successorId = `maa-sup-successor-${randomUUID()}`;
      successors.push(successorId);
      const { status, body } = await refusal(await signed(owner, "POST", "/Memory", {
        id: successorId, agentId: owner.id,
        content: "successor body long enough for the memory gate", supersedes: reference,
      }));
      expect(status, reference).toBe(400);
      expect(body.error, reference).toBe("memory_id_attribute_suffix");
      expect(body.message, reference).toContain("supersedes");
      expect(body.message, reference).not.toContain(reference);
    }
    const after = await readRows([...before.keys(), ...successors]);
    for (const id of successors) expect(after.has(id), `${id} was written`).toBe(false);
    for (const id of before.keys()) {
      expect(after.get(id), `${id} was rewritten`).toEqual(before.get(id));
    }
  }, 30_000);

  it("a grantee and a Basic admin are refused the same way", async () => {
    const grantee = await refusal(await signed(other, "PUT", "/Memory/maa-grantee-successor", {
      id: "maa-grantee-successor", agentId: other.id, content: "grantee successor body long enough for the gate", supersedes: "maa-grant-base.meta",
    }));
    expect(grantee.status).toBe(400);
    expect(grantee.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-grantee-successor"])).size).toBe(0);
    const grantBase = (await readRows(["maa-grant-base"])).get("maa-grant-base");
    expect(grantBase?.id).toBe("maa-grant-base");
    expect(grantBase?.validTo).toBeUndefined();

    const admin = await refusal(await adminHttp("PUT", "/Memory/maa-admin-successor", {
      id: "maa-admin-successor", content: "admin successor body long enough for the gate", supersedes: "maa-sup-base.meta",
    }));
    expect(admin.status).toBe(400);
    expect(admin.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-admin-successor"])).size).toBe(0);
  }, 30_000);

  it("a skill-shaped write is refused and creates no successor", async () => {
    const res = await refusal(await signed(skillOwner, "POST", "/Memory", {
      id: "maa-skill-successor", agentId: skillOwner.id, content: "skill successor body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent", supersedes: "maa-skill-base.meta",
    }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-skill-successor"])).size).toBe(0);
    const skillBase = (await readRows(["maa-skill-base"])).get("maa-skill-base");
    expect(skillBase?.id).toBe("maa-skill-base");
    expect(skillBase?.validTo).toBeUndefined();
  }, 30_000);

  it("a skill POST whose array body id stringifies to an attribute address is refused, and a plain array id is created", async () => {
    const badId = "maa-skill-arr.meta";
    const bad = await refusal(await signed(skillOwner, "POST", "/Memory", {
      id: [badId], agentId: skillOwner.id, content: "skill array id body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    expect(bad.body.message).toContain("id");
    expect(bad.body.message).not.toContain(badId);
    expect((await readRows([badId])).has(badId)).toBe(false);
    expect(await versionsOf(badId)).toEqual([]);

    const goodId = "maa-skill-arr-plain";
    const good = await signed(skillOwner, "POST", "/Memory", {
      id: [goodId], agentId: skillOwner.id, content: "skill plain array id body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    });
    expect([200, 201]).toContain(good.status);
    expect((await readRows([goodId])).get(goodId)?.id).toBe(goodId);
    expect((await versionsOf(goodId)).map((row) => row.kind)).toEqual(["create"]);
  }, 30_000);

  it("a skill Feed POST whose array body id stringifies to an attribute address is refused, and a plain array id is created", async () => {
    const badId = "maa-skill-feed-arr.meta";
    const bad = await refusal(await signed(skillOwner, "POST", "/FeedMemories", {
      id: [badId], agentId: skillOwner.id, content: "feed skill array id body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    expect(bad.body.message).toContain("id");
    expect(bad.body.message).not.toContain(badId);
    expect((await readRows([badId])).has(badId)).toBe(false);
    expect(await versionsOf(badId)).toEqual([]);

    const goodId = "maa-skill-feed-arr-plain";
    const good = await signed(skillOwner, "POST", "/FeedMemories", {
      id: [goodId], agentId: skillOwner.id, content: "feed skill plain array id body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    });
    expect([200, 201]).toContain(good.status);
    expect((await readRows([goodId])).get(goodId)?.id).toBe(goodId);
    expect((await versionsOf(goodId)).map((row) => row.kind)).toEqual(["create"]);
  }, 30_000);

  it("a non-skill Memory POST whose array body id stringifies to an attribute address is refused, and a plain string id is created", async () => {
    const badId = "maa-post-arr.meta";
    const bad = await refusal(await signed(owner, "POST", "/Memory", {
      id: [badId], agentId: owner.id, content: "memory array id body long enough for the gate",
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    expect(bad.body.message).toContain("id");
    expect((await readRows([badId])).has(badId)).toBe(false);

    const goodId = "maa-post-arr-plain";
    const good = await signed(owner, "POST", "/Memory", {
      id: goodId, agentId: owner.id, content: "memory plain id body long enough for the gate",
    });
    expect([200, 201]).toContain(good.status);
    expect((await readRows([goodId])).get(goodId)?.id).toBe(goodId);
  }, 30_000);

  it("a non-skill Feed POST whose array body id stringifies to an attribute address is refused, and a plain string id is created", async () => {
    const badId = "maa-feed-arr.meta";
    const bad = await refusal(await signed(owner, "POST", "/FeedMemories", {
      id: [badId], agentId: owner.id, content: "feed array id body long enough for the gate",
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    expect(bad.body.message).toContain("id");
    expect((await readRows([badId])).has(badId)).toBe(false);

    const goodId = "maa-feed-arr-plain";
    const good = await signed(owner, "POST", "/FeedMemories", {
      id: goodId, agentId: owner.id, content: "feed plain id body long enough for the gate",
    });
    expect([200, 201]).toContain(good.status);
    expect((await readRows([goodId])).get(goodId)?.id).toBe(goodId);
  }, 30_000);

  it("a skill-tagged Feed POST with an attribute id or an attribute reference creates no successor or version, and an accepted skill control is created", async () => {
    await rawRow("maa-feed-skill-base", skillOwner.id, { tags: ["skill"], trigger: "when the test asks", durability: "persistent" });
    const before = (await readRows(["maa-feed-skill-base"])).get("maa-feed-skill-base");
    expect(before?.id).toBe("maa-feed-skill-base");

    const idDenied = await refusal(await signed(skillOwner, "POST", "/FeedMemories", {
      id: "maa-feed-skill-new.meta", agentId: skillOwner.id, content: "feed skill attribute id body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    }));
    expect(idDenied.status).toBe(400);
    expect(idDenied.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-feed-skill-new.meta"])).has("maa-feed-skill-new.meta")).toBe(false);
    expect(await versionsOf("maa-feed-skill-new.meta")).toEqual([]);

    const refDenied = await refusal(await signed(skillOwner, "POST", "/FeedMemories", {
      id: "maa-feed-skill-succ", agentId: skillOwner.id, content: "feed skill attribute reference body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent", supersedes: "maa-feed-skill-base.meta",
    }));
    expect(refDenied.status).toBe(400);
    expect(refDenied.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-feed-skill-succ"])).has("maa-feed-skill-succ")).toBe(false);
    expect(await versionsOf("maa-feed-skill-succ")).toEqual([]);
    expect((await readRows(["maa-feed-skill-base"])).get("maa-feed-skill-base")).toEqual(before);

    const control = await signed(skillOwner, "POST", "/FeedMemories", {
      id: "maa-feed-skill-ok", agentId: skillOwner.id, content: "feed skill accepted control body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent",
    });
    expect([200, 201]).toContain(control.status);
    expect((await readRows(["maa-feed-skill-ok"])).get("maa-feed-skill-ok")?.id).toBe("maa-feed-skill-ok");
    expect((await versionsOf("maa-feed-skill-ok")).map((row) => row.kind)).toEqual(["create"]);
  }, 60_000);

  it("collection PATCH and addressed Feed id refusals; accepted references use addressed PATCH and collection Feed", async () => {
    await rawRow("maa-pp-base", owner.id);
    const before = (await readRows(["maa-pp-base"])).get("maa-pp-base");

    const badBodyId = await refusal(await adminHttp("PATCH", "/Memory/", { id: "maa-pp-base.meta", content: "patch body id long enough for the gate" }));
    expect(badBodyId.status).toBe(400);
    expect(badBodyId.body.error).toBe("memory_id_attribute_suffix");

    const badReference = await refusal(await signed(owner, "PATCH", "/Memory/maa-pp-base", { id: "maa-pp-base", supersedes: "maa-pp-base.meta" }));
    expect(badReference.status).toBe(400);
    expect(badReference.body.error).toBe("memory_id_attribute_suffix");
    const afterRefusal = (await readRows(["maa-pp-base"])).get("maa-pp-base");
    expect(afterRefusal?.id).toBe("maa-pp-base");
    expect(afterRefusal?.content).toBe(before?.content);
    expect(afterRefusal?.supersedes).toBeUndefined();

    const addressedFeed = await refusal(await signed(owner, "POST", "/FeedMemories/maa-feed-url.meta", { agentId: owner.id, content: "feed url id long enough for the gate" }));
    expect(addressedFeed.status).toBe(400);
    expect(addressedFeed.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-feed-url.meta", "maa-feed-url"])).size).toBe(0);

    const patchControl = await signed(owner, "PATCH", "/Memory/maa-pp-base", { id: "maa-pp-base", supersedes: "prior%2541" });
    expect([200, 204]).toContain(patchControl.status);
    expect((await readRows(["maa-pp-base"])).get("maa-pp-base")?.supersedes).toBe("prior%2541");

    const feedControl = await signed(owner, "POST", "/FeedMemories", { id: "maa-feed-pct", agentId: owner.id, content: "feed accepted reference long enough for the gate", supersedes: "prior%2541" });
    expect([200, 201]).toContain(feedControl.status);
    expect((await readRows(["maa-feed-pct"])).get("maa-feed-pct")?.supersedes).toBe("prior%2541");
  }, 60_000);

  it("a FeedMemories supersedes reference that addresses an attribute is refused and writes no row", async () => {
    const res = await refusal(await signed(owner, "POST", "/FeedMemories", {
      id: "maa-feed-sup", agentId: owner.id,
      content: "feed supersedes reference long enough for the gate",
      supersedes: "maa-feed-sup-pred.meta",
    }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect(res.body.message).toContain("supersedes");
    expect(res.body.message).not.toContain("maa-feed-sup-pred.meta");
    expect((await readRows(["maa-feed-sup", "maa-feed-sup-pred.meta"])).size).toBe(0);
  }, 30_000);

  it("a FeedMemories body id that addresses an attribute is refused, and a plain id is written (control)", async () => {
    const bad = await refusal(await signed(owner, "POST", "/FeedMemories", {
      id: "maa-feed-body.meta", agentId: owner.id, content: "feed body id long enough for the gate",
    }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-feed-body.meta", "maa-feed-body"])).size).toBe(0);

    const good = await signed(owner, "POST", "/FeedMemories", {
      id: "maa-feed-body-good", agentId: owner.id, content: "feed plain body long enough for the gate",
    });
    expect([200, 201]).toContain(good.status);
    expect((await readRows(["maa-feed-body-good"])).get("maa-feed-body-good")?.id).toBe("maa-feed-body-good");
  }, 30_000);
});

describe("flair#3435 — two ambiguous Memory records are skipped and the ordinary sibling merges", () => {
  const fedRow = (id: string, supersedes?: string) => ({
    table: "Memory", id,
    data: { id, agentId: owner.id, content: `fed ${id}`, visibility: "shared", createdAt: new Date().toISOString(), ...(supersedes ? { supersedes } : {}) },
    updatedAt: new Date().toISOString(),
  });

  it("two ambiguous Memory records are skipped and the ordinary sibling merges", async () => {
    const signedBody = signBodyFresh({
      instanceId: PEER,
      records: [fedRow("maa-fed-row.meta"), fedRow("maa-fed-sup", "maa-fed-sup.meta"), fedRow("maa-fed-control")],
      lamportClock: Date.now(),
    }, peerKeys.secretKey);
    const res = await fetch(`${harper.httpURL}/FederationSync`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody), signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(1);
    expect(body.skipped).toBe(2);
    expect(body.skippedReasons).toEqual({ memory_attribute_suffix_not_federated: 2 });
    const rows = await readRows(["maa-fed-row.meta", "maa-fed-row", "maa-fed-sup", "maa-fed-control"]);
    expect(rows.size).toBe(1);
    expect(rows.has("maa-fed-row.meta")).toBe(false);
    expect(rows.has("maa-fed-row")).toBe(false);
    expect(rows.has("maa-fed-sup")).toBe(false);
    expect(rows.get("maa-fed-control")?.id).toBe("maa-fed-control");
    expect(rows.get("maa-fed-control")?.content).toBe("fed maa-fed-control");
  }, 60_000);

  it("an existing row whose stored supersedes addresses an attribute is skipped unchanged, and an eligible sibling merges", async () => {
    await insertMemoryRows(harper, [{
      id: "maa-fed-exist", agentId: owner.id, content: "stored maa-fed-exist", contentHash: "maa-fed-exist",
      visibility: "shared", archived: false, instanceToken: randomUUID(),
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", supersedes: "a.meta",
    }]);
    const before = (await readRows(["maa-fed-exist"])).get("maa-fed-exist");
    expect(before?.id).toBe("maa-fed-exist");
    expect(before?.supersedes).toBe("a.meta");

    const signedBody = signBodyFresh({
      instanceId: PEER,
      records: [
        {
          table: "Memory", id: "maa-fed-exist",
          data: { id: "maa-fed-exist", agentId: owner.id, content: "incoming newer", visibility: "shared", createdAt: "2026-02-01T00:00:00.000Z" },
          updatedAt: new Date().toISOString(),
        },
        fedRow("maa-fed-exist-ok"),
      ],
      lamportClock: Date.now(),
    }, peerKeys.secretKey);
    const res = await fetch(`${harper.httpURL}/FederationSync`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody), signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.merged, JSON.stringify(body)).toBe(1);
    expect(body.skipped).toBe(1);
    expect(body.skippedReasons).toEqual({ memory_attribute_suffix_not_federated: 1 });
    const after = await readRows(["maa-fed-exist", "maa-fed-exist-ok"]);
    expect(after.get("maa-fed-exist")).toEqual(before);
    expect(after.get("maa-fed-exist-ok")?.content).toBe("fed maa-fed-exist-ok");
  }, 60_000);
});
