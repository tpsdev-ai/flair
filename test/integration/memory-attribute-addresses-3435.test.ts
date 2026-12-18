/**
 * memory-attribute-addresses-3435.test.ts — flair#3435, real Harper.
 *
 * A Memory id or `supersedes` reference that addresses a declared Memory
 * attribute (`x.meta`, at the string as sent or any of up to four single
 * decodes) acts over REST on the base row `x` through Harper's by-id path, so Memory's
 * write and delete paths refuse it with `memory_id_attribute_suffix`. Most
 * refusals here read the committed rows back; a plain-id control is present
 * only where a case states one.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf, insertMemoryRows } from "../helpers/own-harper-instance";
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
async function rawRow(id: string, agentId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await insertMemoryRows(harper, [{
    id, agentId, content: `RAW ${id}`, contentHash: id, visibility: "shared", archived: false,
    instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", ...extra,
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

let harper: HarperInstance;
const owner = mkAgent("maa-owner");
const other = mkAgent("maa-other");
const skillOwner = mkAgent("maa-skill-owner");

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  await seedAgent(owner);
  await seedAgent(other);
  await seedAgent(skillOwner);
  await seedGrant(owner.id, other.id, "write");
  await rawRow("maa-sup-base", owner.id);
  await rawRow("maa-literal-pct", owner.id);
  await rawRow("maa-archive-row", owner.id, { supersedes: "maa-archive-row.meta" });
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

  it("addressed POST, PUT and PATCH of a suffixed URL id are refused, existing or missing base", async () => {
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

  it("a re-embed PATCH and an admin _reindex PUT are refused before their branches", async () => {
    await rawRow("maa-reembed", owner.id);
    const reembed = await refusal(await signed(owner, "PATCH", "/Memory/maa-reembed.meta", { embedding: null, embeddingModel: null }));
    expect(reembed.status).toBe(400);
    expect(reembed.body.error).toBe("memory_id_attribute_suffix");

    const reindex = await refusal(await adminHttp("PUT", "/Memory/maa-reembed.meta", { id: "maa-reembed.meta", _reindex: true }));
    expect(reindex.status).toBe(400);
    expect(reindex.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-reembed"])).get("maa-reembed")?.embeddingModel).toBeUndefined();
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

  it("Basic-admin DELETE of an encoded attribute suffix is refused and the row is unchanged", async () => {
    await rawRow("maa-del-admin", owner.id);
    const res = await refusal(await adminHttp("DELETE", "/Memory/maa-del-admin%2Emeta"));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-del-admin"])).get("maa-del-admin")?.id).toBe("maa-del-admin");
  }, 30_000);
});

describe("flair#3435 — supersession references that address an attribute create nothing and close neither key", () => {
  it("an owner POST with an ambiguous reference refuses and closes neither the base nor the literal row", async () => {
    await rawRow("maa-literal-pct%2Emeta", owner.id);
    const before = await readRows(["maa-sup-base", "maa-literal-pct", "maa-literal-pct%2Emeta"]);
    for (const reference of ["maa-sup-base.meta", "maa-literal-pct%252Emeta"]) {
      const { status, body } = await refusal(await signed(owner, "POST", "/Memory", {
        id: `maa-sup-successor-${randomUUID()}`, agentId: owner.id,
        content: "successor body long enough for the memory gate", supersedes: reference,
      }));
      expect(status, reference).toBe(400);
      expect(body.error, reference).toBe("memory_id_attribute_suffix");
      expect(body.message, reference).toContain("supersedes");
      expect(body.message, reference).not.toContain(reference);
    }
    const after = await readRows(["maa-sup-base", "maa-literal-pct", "maa-literal-pct%2Emeta"]);
    for (const id of before.keys()) {
      expect(after.get(id)?.validTo ?? null, `${id} was closed`).toBe(before.get(id)?.validTo ?? null);
      expect(after.get(id)?.supersedes, `${id} was rewritten`).toBe(before.get(id)?.supersedes);
    }
  }, 30_000);

  it("a grantee and a Basic admin are refused the same way", async () => {
    const grantee = await refusal(await signed(other, "PUT", "/Memory/maa-grantee-successor", {
      id: "maa-grantee-successor", agentId: other.id, content: "grantee successor body long enough for the gate", supersedes: "maa-grant-base.meta",
    }));
    expect(grantee.status).toBe(400);
    expect(grantee.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-grantee-successor"])).size).toBe(0);
    expect((await readRows(["maa-grant-base"])).get("maa-grant-base")?.validTo).toBeUndefined();

    const admin = await refusal(await adminHttp("PUT", "/Memory/maa-admin-successor", {
      id: "maa-admin-successor", content: "admin successor body long enough for the gate", supersedes: "maa-sup-base.meta",
    }));
    expect(admin.status).toBe(400);
    expect(admin.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-admin-successor"])).size).toBe(0);
  }, 30_000);

  it("a skill-shaped write is refused before the skill writer runs", async () => {
    const res = await refusal(await signed(skillOwner, "POST", "/Memory", {
      id: "maa-skill-successor", agentId: skillOwner.id, content: "skill successor body long enough for the gate",
      trigger: "when the test asks", tags: ["skill"], durability: "persistent", supersedes: "maa-skill-base.meta",
    }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-skill-successor"])).size).toBe(0);
    expect((await readRows(["maa-skill-base"])).get("maa-skill-base")?.validTo).toBeUndefined();
  }, 30_000);

  it("a PATCH and a feed write refuse an ambiguous reference before it is persisted", async () => {
    await rawRow("maa-patch-base", owner.id);
    const patch = await refusal(await signed(owner, "PATCH", "/Memory/maa-patch-base", { id: "maa-patch-base", supersedes: "maa-patch-base.meta" }));
    expect(patch.status).toBe(400);
    expect(patch.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-patch-base"])).get("maa-patch-base")?.supersedes).toBeUndefined();

    const feed = await refusal(await signed(owner, "POST", "/FeedMemories", {
      id: "maa-feed-sup", agentId: owner.id, content: "feed successor body long enough for the gate", supersedes: "maa-feed-sup.meta",
    }));
    expect(feed.status).toBe(400);
    expect(feed.body.error).toBe("memory_id_attribute_suffix");
    expect((await readRows(["maa-feed-sup"])).size).toBe(0);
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

describe("flair#3435 — /MemoryArchive refuses a stored ambiguous reference", () => {
  it("a dotted body id is refused before any read", async () => {
    const { status, body } = await refusal(await signed(owner, "POST", "/MemoryArchive", { id: "maa-arc-body.meta", action: "basement" }));
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
  }, 30_000);

  it("a raw-seeded successor with an ambiguous stored reference is refused and unchanged", async () => {
    const before = (await readRows(["maa-archive-row"])).get("maa-archive-row");
    const { status, body } = await refusal(await signed(owner, "POST", "/MemoryArchive", { id: "maa-archive-row", action: "basement" }));
    expect(status).toBe(400);
    expect(body.error).toBe("memory_id_attribute_suffix");
    const after = (await readRows(["maa-archive-row"])).get("maa-archive-row");
    expect(after?.archived).toBe(before?.archived ?? false);
    expect(after?.supersedes).toBe(before?.supersedes);
  }, 30_000);
});

describe("flair#3435 — federation skips an ambiguous row and merges its sibling", () => {
  const peerKeys = nacl.sign.keyPair();
  const PEER = "maa-fed-peer";
  const fedRow = (id: string, supersedes?: string) => ({
    table: "Memory", id,
    data: { id, agentId: owner.id, content: `fed ${id}`, visibility: "shared", createdAt: new Date().toISOString(), ...(supersedes ? { supersedes } : {}) },
    updatedAt: new Date().toISOString(),
  });

  it("the ambiguous record is skipped non-retryably, the ordinary sibling merges", async () => {
    await adminOp({
      operation: "upsert", database: "flair", table: "Peer",
      records: [{ id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: new Date().toISOString() }],
    });
    const signedBody = signBodyFresh({
      instanceId: PEER,
      records: [fedRow("maa-fed-row.meta"), fedRow("maa-fed-control")],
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
    const rows = await readRows(["maa-fed-row.meta", "maa-fed-row", "maa-fed-control"]);
    expect(rows.has("maa-fed-row.meta")).toBe(false);
    expect(rows.has("maa-fed-row")).toBe(false);
    expect(rows.get("maa-fed-control")?.content).toBe("fed maa-fed-control");
  }, 60_000);

  it("a record whose supersedes reference addresses an attribute is skipped, and its plain sibling merges", async () => {
    const signedBody = signBodyFresh({
      instanceId: PEER,
      records: [fedRow("maa-fed-sup", "maa-fed-sup.meta"), fedRow("maa-fed-sup-control")],
      lamportClock: Date.now(),
    }, peerKeys.secretKey);
    const res = await fetch(`${harper.httpURL}/FederationSync`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody), signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.skippedReasons).toEqual({ memory_attribute_suffix_not_federated: 1 });
    const rows = await readRows(["maa-fed-sup", "maa-fed-sup-control"]);
    expect(rows.has("maa-fed-sup")).toBe(false);
    expect(rows.get("maa-fed-sup-control")?.supersedes).toBeUndefined();
  }, 60_000);
});

describe("flair#3435 — operator recovery stays on the raw table by exact key", () => {
  it("a literal dotted row is read back and purged without touching its base", async () => {
    await rawRow("maa-recover", owner.id);
    await rawRow("maa-recover.meta", owner.id);
    const exact = await readRows(["maa-recover.meta"]);
    expect(exact.get("maa-recover.meta")?.id).toBe("maa-recover.meta");

    const purge = await adminHttp("POST", "/MemoryPurge", { ids: ["maa-recover.meta"] });
    expect([200, 201]).toContain(purge.status);
    const after = await readRows(["maa-recover", "maa-recover.meta"]);
    expect(after.has("maa-recover.meta")).toBe(false);
    expect(after.get("maa-recover")?.id).toBe("maa-recover");
  }, 30_000);

  it("the AdminMemory detail view reads the literal dotted row, not its base", async () => {
    await rawRow("maa-adm", owner.id, { content: "BASE-ROW-CONTENT" });
    await rawRow("maa-adm.meta", owner.id, { content: "LITERAL-ROW-CONTENT" });
    const res = await adminHttp("GET", `/AdminMemory?id=${encodeURIComponent("maa-adm.meta")}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("LITERAL-ROW-CONTENT");
    expect(html).not.toContain("BASE-ROW-CONTENT");
  }, 30_000);
});
