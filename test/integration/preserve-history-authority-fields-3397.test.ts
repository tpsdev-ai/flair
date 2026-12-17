// flair#3397 — memory.update(..., { preserveHistory: true }) on a memory that
// carries the five Memory fields protected by the authority guard. The stored
// successor, of a plain memory or of a skill, has `supersedes` set and none of
// those properties; the superseded record keeps its content and their values.
// A signed SDK PUT carrying promotionStatus is refused, and classifyError names it.
//
// Drives the flair-client SDK (the entry point of the SDK-backed stdio MCP
// server's memory_update tool) against a real ephemeral Harper; the file
// refuses HARPER_HTTP_URL before setup. The guarded fields are seeded with
// Harper's admin `update` operation, which writes the table directly (the
// promotion workflow's own path is not under test here).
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
import { classifyError } from "../../packages/flair-mcp/src/errors";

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

/** Synthetic values for each guarded field: the verdict is bound to the stored
 *  content's hash, so the read returns it; the write-back marker is a
 *  placeholder. */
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

/** Registers an agent and writes its signing key file. */
async function registeredAgent(): Promise<{ agentId: string; keyPath: string }> {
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
  return { agentId, keyPath };
}

/** Registers a signing agent, writes `content` with `tags` through the SDK,
 *  seeds every guarded field, and checks that the read the client builds the
 *  successor from returns the seeded values. */
async function seededMemory(content: string, tags: string[]) {
  const { agentId, keyPath } = await registeredAgent();
  const client = new FlairClient({ agentId, url: harper.httpURL, keyPath });

  const original: any = await client.memory.write(content, { durability: "persistent", tags });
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
  return { client, originalId, before: await rawMemory(harper, originalId) };
}

/** preserveHistory-updates `originalId` to `content`; checks the stored
 *  successor has `supersedes` and no guarded property, and that the old
 *  record's content and guarded fields are unchanged. */
async function updateAndCheck(client: FlairClient, originalId: string, before: Record<string, unknown>, content: string) {
  const successor: any = await client.memory.update(originalId, content, { preserveHistory: true });
  const successorId: string = successor.id;
  expect(successorId, "preserveHistory writes a new id").not.toBe(originalId);

  const stored = await rawMemory(harper, successorId);
  expect(stored.supersedes).toBe(originalId);
  expect(stored.content).toBe(content);
  for (const field of AUTHORITY_FIELDS.Memory) {
    expect(Object.hasOwn(stored, field), `successor must not have ${field}: ${JSON.stringify(stored[field])}`).toBe(false);
  }

  const after = await rawMemory(harper, originalId);
  expect(after.content).toBe(before.content);
  for (const field of AUTHORITY_FIELDS.Memory) {
    expect(after[field], `the old record keeps ${field}`).toBe(before[field]);
  }
  return stored;
}

describe("flair#3397 — preserveHistory successor omits the server's authority fields", () => {
  beforeAll(async () => {
    if (process.env.HARPER_HTTP_URL) throw new Error("requires isolated Harper; unset HARPER_HTTP_URL");
    harper = await startHarper();
    keyDir = await mkdtemp(join(tmpdir(), "flair-3397-keys-"));
  }, HARPER_STARTUP_BUDGET_MS);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
    if (keyDir) await rm(keyDir, { recursive: true, force: true, maxRetries: 4 });
  }, HARPER_STOP_BUDGET_MS);

  test("the stored successor has supersedes set and no guarded property; the old record keeps its fields", async () => {
    const { client, originalId, before } = await seededMemory("The release checklist requires a signed tag.", []);
    await updateAndCheck(client, originalId, before, "The release checklist requires a signed tag and a green CI run.");
  }, 60_000);

  test("a skill successor with changed content is stored with no guarded property; the old version keeps its fields", async () => {
    const { client, originalId, before } = await seededMemory("Run the release checklist before tagging.", ["skill"]);
    const stored = await updateAndCheck(client, originalId, before, "Run the release checklist and wait for CI before tagging.");
    expect(stored.tags).toContain("skill");
  }, 60_000);

  test("a skill successor with identical content is stored with no guarded property; the old version keeps its fields", async () => {
    const { client, originalId, before } = await seededMemory("Rebase on main before opening a pull request.", ["skill"]);
    const stored = await updateAndCheck(client, originalId, before, "Rebase on main before opening a pull request.");
    expect(stored.tags).toContain("skill");
  }, 60_000);

  test("a signed SDK PUT carrying promotionStatus is refused, classifyError names the field, and no row is stored", async () => {
    const { agentId, keyPath } = await registeredAgent();
    // The SDK module flair-mcp resolves, so its FlairError is the class classifyError checks.
    const sdk = await import(Bun.resolveSync("@tpsdev-ai/flair-client", join(import.meta.dir, "../../packages/flair-mcp/src")));
    expect(sdk.MEMORY_AUTHORITY_FIELDS).toEqual(AUTHORITY_FIELDS.Memory);
    const client = new sdk.FlairClient({ agentId, url: harper.httpURL, keyPath });
    const id = `${agentId}-${randomUUID()}`;
    let error: unknown = null;
    try {
      await client.request("PUT", `/Memory/${id}`, {
        id, agentId, content: "A record that names its own promotion verdict.", durability: "persistent", promotionStatus: "approved",
      });
    } catch (err) {
      error = err;
    }
    expect(error, "the PUT must be refused").toBeInstanceOf(sdk.FlairError);
    expect(classifyError(error, harper.httpURL)).toBe(
      'field_refused: {"error":"forbidden: promotionStatus is set by the promotion workflow"}\n' +
      "The server refused a write involving the server-managed field 'promotionStatus'.",
    );
    const res = await adminOp(harper, {
      operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"],
    });
    const text = await res.text();
    expect(res.status, `search_by_id ${id} → ${res.status}: ${text}`).toBe(200);
    expect(JSON.parse(text), "no row is stored").toEqual([]);
  }, 60_000);
});
