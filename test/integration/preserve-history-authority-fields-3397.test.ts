// flair#3397 — memory.update(..., { preserveHistory: true }) on a memory that
// carries the fields the server's authority guard reserves (promotion verdict,
// write-back marker). The successor must be written, linked by `supersedes`,
// and carry none of those fields; the superseded record keeps its own.
//
// Drives the flair-client SDK (the entry point the MCP memory_update tool
// calls) against a real, HOME-isolated ephemeral Harper. The guarded fields
// are seeded with Harper's admin `update` operation, which writes the table
// directly (the promotion workflow's own path is not under test here).
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, HarperInstance, HARPER_STARTUP_BUDGET_MS, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { FlairClient } from "../../packages/flair-client/src/client";
import { AUTHORITY_FIELDS } from "../../resources/authority-field-guard";
import { promotionContentHash } from "../../resources/promotion-binding";

async function adminOp(harper: HarperInstance, op: Record<string, unknown>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify(op),
  });
}

async function rawMemory(harper: HarperInstance, id: string): Promise<Record<string, unknown>> {
  const res = await adminOp(harper, {
    operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `search_by_id ${id} → ${res.status}: ${text}`).toBe(200);
  const rows = JSON.parse(text) as Record<string, unknown>[];
  expect(rows.length, `search_by_id ${id} must return one row: ${text}`).toBe(1);
  return rows[0];
}

/** A value for each guarded field, as the promotion workflow and write-back
 *  would leave it: the verdict is bound to the stored content's hash, so the
 *  read returns it. */
function seededValues(agentId: string, storedContent: unknown): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of AUTHORITY_FIELDS.Memory) values[field] = `${field}-seeded`;
  values.promotionStatus = "approved";
  values.promotedAt = new Date(Date.now() - 3600_000).toISOString();
  values.promotedBy = agentId;
  values.promotionContentHash = promotionContentHash(storedContent);
  return values;
}

let harper: HarperInstance;
let keyDir: string;

describe("flair#3397 — preserveHistory successor omits the server's authority fields", () => {
  beforeAll(async () => {
    harper = await startHarper();
    keyDir = await mkdtemp(join(tmpdir(), "flair-3397-keys-"));
  }, HARPER_STARTUP_BUDGET_MS);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
    if (keyDir) await rm(keyDir, { recursive: true, force: true, maxRetries: 4 });
  }, HARPER_STOP_BUDGET_MS);

  test("the successor is written with supersedes set and no guarded field; the old record keeps its fields", async () => {
    const kp = nacl.sign.keyPair();
    const agentId = `agent-a-${randomUUID()}`;
    const reg = await adminOp(harper, {
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: agentId, name: agentId, role: "agent", publicKey: Buffer.from(kp.publicKey).toString("base64"), createdAt: new Date().toISOString() }],
    });
    expect(reg.status, `Agent insert → ${reg.status}`).toBe(200);
    // A 32-byte key file is read as a raw Ed25519 seed (flair-client auth.ts).
    const keyPath = join(keyDir, `${agentId}.key`);
    await writeFile(keyPath, Buffer.from(kp.secretKey.slice(0, 32)));
    const client = new FlairClient({ agentId, url: harper.httpURL, keyPath });

    const original: any = await client.memory.write("The release checklist requires a signed tag.", { durability: "persistent" });
    const originalId: string = original.id;
    expect(typeof originalId, `write must return an id: ${JSON.stringify(original)}`).toBe("string");

    const seeded = seededValues(agentId, (await rawMemory(harper, originalId)).content);
    const seed = await adminOp(harper, {
      operation: "update", database: "flair", table: "Memory", records: [{ id: originalId, ...seeded }],
    });
    expect(seed.status, `seed update → ${seed.status}: ${await seed.text()}`).toBe(200);

    // Precondition: the read the client builds the successor from returns the
    // guarded fields, so the spread would copy them.
    const read: any = await client.memory.get(originalId);
    for (const field of AUTHORITY_FIELDS.Memory) {
      expect(read?.[field], `precondition: GET /Memory returns ${field}`).toBe(seeded[field]);
    }
    const before = await rawMemory(harper, originalId);

    const successor: any = await client.memory.update(originalId, "The release checklist requires a signed tag and a green CI run.", { preserveHistory: true });
    const successorId: string = successor.id;
    expect(successorId, "preserveHistory writes a new id").not.toBe(originalId);

    const stored = await rawMemory(harper, successorId);
    expect(stored.supersedes).toBe(originalId);
    expect(stored.content).toBe("The release checklist requires a signed tag and a green CI run.");
    for (const field of AUTHORITY_FIELDS.Memory) {
      expect(stored[field] ?? null, `successor must not carry ${field}`).toBeNull();
    }

    const after = await rawMemory(harper, originalId);
    expect(after.content).toBe(before.content);
    for (const field of AUTHORITY_FIELDS.Memory) {
      expect(after[field], `the old record keeps ${field}`).toBe(before[field]);
    }
  }, 60_000);
});
