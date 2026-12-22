/**
 * memory-collection-put-refusal-3457.test.ts — flair#3457, real Harper.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { assertOwnInstance, basicAuthOf, insertMemoryRows } from "../helpers/own-harper-instance";
import { EMBEDDING_UPDATE_FIELDS } from "../helpers/embedding-writer-race";
import { computeContentHash } from "../../resources/memory-feed-lib.ts";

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
async function rawRow(id: string, agentId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await insertMemoryRows(harper, [{
    id, agentId, content: `RAW ${id}`, contentHash: id, visibility: "shared", archived: false,
    instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", ...extra,
  }]);
}
async function readRows(ids: string[]): Promise<Map<string, any>> {
  const rows = await adminOp({
    operation: "search_by_hash", database: "flair", table: "Memory", hash_values: ids, get_attributes: ["*"],
  }) as any[];
  return new Map(rows.map((row) => [String(row.id), row]));
}

// The embedding is written in the background and can land between the two reads.
function expectUnchangedRow(after: any, before: any): void {
  expect(before).toBeDefined();
  expect(after).toBeDefined();
  const beforeCopy = { ...before };
  const afterCopy = { ...after };
  for (const field of EMBEDDING_UPDATE_FIELDS) {
    delete beforeCopy[field];
    delete afterCopy[field];
  }
  expect(afterCopy).toEqual(beforeCopy);
  if (typeof before.embeddedContentHash === "string" || typeof after.embeddedContentHash === "string") {
    expect(after.embeddedContentHash).toBe(computeContentHash(before.agentId, before.content));
  }
}
let harper: HarperInstance;
const admin = mkAgent("agent-admin");

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  await adminOp({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: admin.id, name: admin.id, role: "admin", publicKey: admin.publicKey, createdAt: new Date().toISOString() }],
  });
}, 240_000);

afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

describe("flair#3457 — a collection PUT answers an element's refusal", () => {
  it("answers the refusal and leaves the stored row unchanged", async () => {
    await rawRow("mcp-stored", "agent-a");
    const before = (await readRows(["mcp-stored"])).get("mcp-stored");
    expect(before?.content).toBe("RAW mcp-stored");
    const element = { id: "mcp-stored", _reindex: true, content: "changed text long enough for the gate" };
    const single = await signed(admin, "PUT", `/Memory/${element.id}`, element);
    const singleText = await single.text();
    expect(single.status).toBe(409);
    expect(JSON.parse(singleText)).toEqual({
      error: "reindex_would_change_row",
      message: "the _reindex re-PUT may not change 'content'",
    });
    const res = await signed(admin, "PUT", "/Memory/", [element]);
    const text = await res.text();
    expect(res.status).toBe(single.status);
    expect(text).toBe(singleText);
    const after = await readRows(["mcp-stored"]);
    expectUnchangedRow(after.get("mcp-stored"), before);
  }, 60_000);

  it("two elements: the refused second element's status is answered and the valid first element's row is stored", async () => {
    await rawRow("mcp-two-stored", "agent-a");
    const before = (await readRows(["mcp-two-stored"])).get("mcp-two-stored");
    const res = await signed(admin, "PUT", "/Memory/", [
      { id: "mcp-two-first", agentId: "agent-a", content: "first element text long enough for the gate" },
      { id: "mcp-two-stored", _reindex: true, content: "changed text long enough for the gate" },
    ]);
    const text = await res.text();
    expect(res.status).toBe(409);
    expect(JSON.parse(text)).toEqual({
      error: "reindex_would_change_row",
      message: "the _reindex re-PUT may not change 'content'",
    });
    const rows = await readRows(["mcp-two-first", "mcp-two-stored"]);
    expect(rows.get("mcp-two-first")?.content).toBe("first element text long enough for the gate");
    expectUnchangedRow(rows.get("mcp-two-stored"), before);
  }, 60_000);
});
