/**
 * flair#3397 — memory.update(..., { preserveHistory: true }) copied the five
 * Memory fields protected by the authority guard onto the new record, the
 * server refused the write, and for a signed request the SDK-backed stdio MCP
 * server's error text blamed the signing key.
 *
 * The client's strip list is the guard's Memory list, the new record the
 * client sends (captured from a stubbed fetch) passes the real guard, and the
 * client reads the refused field out of the guard's own 403 bodies only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { AUTHORITY_FIELDS, guardAuthorityFields } from "../../resources/authority-field-guard";
import { MEMORY_AUTHORITY_FIELDS, authorityFieldRefused } from "../../packages/flair-client/src/authority-fields";
import { FlairClient } from "../../packages/flair-client/src/client";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("flair#3397 — one authority list for the server guard and the client", () => {
  test("the server guard's Memory list is the client's list", () => {
    expect([...AUTHORITY_FIELDS.Memory]).toEqual([...MEMORY_AUTHORITY_FIELDS]);
  });

  test("a preserveHistory successor built from a record carrying every guarded field passes the server guard", async () => {
    const existing: Record<string, unknown> = {
      id: "mem-1", agentId: "agent-a", content: "old content", durability: "persistent",
      createdAt: "2026-01-01T00:00:00Z",
    };
    for (const field of AUTHORITY_FIELDS.Memory) existing[field] = `${field}-stored`;
    const puts: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "GET") return new Response(JSON.stringify(existing), { status: 200 });
      puts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ written: true }), { status: 200 });
    }) as typeof fetch;

    // authMode "basic" does no key-file lookup, so a key file in the real home
    // cannot decide this case.
    const client = new FlairClient({ agentId: "agent-a", url: "http://127.0.0.1:1", authMode: "basic" });
    await client.memory.update("mem-1", "new content", { preserveHistory: true });

    expect(puts.length).toBe(1);
    const successor = puts[0];
    expect(successor.supersedes).toBe("mem-1");
    for (const field of AUTHORITY_FIELDS.Memory) {
      expect(Object.hasOwn(successor, field), `successor carries ${field}`).toBe(false);
    }
    // The real guard, with no stored row (the successor's id is new).
    expect(await guardAuthorityFields(() => undefined, successor, "Memory")).toBeNull();
  });
});

/** Every refusal the guard emits: table, field and the literal 403 body. */
const GUARD_REFUSALS: ["Memory" | "MemoryCandidate", string, string][] = [
  ["Memory", "promotionStatus", '{"error":"forbidden: promotionStatus is set by the promotion workflow"}'],
  ["Memory", "promotedAt", '{"error":"forbidden: promotedAt is set by the promotion workflow"}'],
  ["Memory", "promotedBy", '{"error":"forbidden: promotedBy is set by the promotion workflow"}'],
  ["Memory", "promotionContentHash", '{"error":"forbidden: promotionContentHash is set by the promotion workflow"}'],
  ["Memory", "writeBackWriteId", '{"error":"forbidden: writeBackWriteId is set by write-back"}'],
  ["MemoryCandidate", "promotedRowId", '{"error":"forbidden: promotedRowId is set by the promotion workflow"}'],
  ["MemoryCandidate", "promotedRowInstanceToken", '{"error":"forbidden: promotedRowInstanceToken is set by the promotion workflow"}'],
];

describe("flair#3397 — the client reads the field out of the real guard's refusal", () => {
  test("the real guard's 403 body for each field of both tables is the pinned literal", async () => {
    expect(GUARD_REFUSALS.map(([table, field]) => `${table}.${field}`)).toEqual([
      ...AUTHORITY_FIELDS.Memory.map((field) => `Memory.${field}`),
      ...AUTHORITY_FIELDS.MemoryCandidate.map((field) => `MemoryCandidate.${field}`),
    ]);
    for (const [table, field, body] of GUARD_REFUSALS) {
      const refusal = await guardAuthorityFields(() => undefined, { [field]: "forged" }, table);
      expect(refusal?.status, `${table}.${field}`).toBe(403);
      expect(await refusal!.text(), `${table}.${field}`).toBe(body);
    }
  });

  test("each guard refusal yields its field at 403 and nothing at 401", () => {
    for (const [table, field, body] of GUARD_REFUSALS) {
      expect(authorityFieldRefused(403, body), `${table}.${field}`).toBe(field);
      expect(authorityFieldRefused(401, body), `${table}.${field} at 401`).toBeNull();
    }
  });

  test("a 403 body the guard does not emit yields no field", () => {
    for (const body of [
      '{"error":"forbidden"}', "forbidden", "", "null",
      '{"error":"forbidden: visibility is set by the owner or an admin"}',
      // An unrelated field name.
      '{"error":"forbidden: visibility is set by the promotion workflow"}',
      // A field with the other field's workflow.
      '{"error":"forbidden: promotedAt is set by write-back"}',
      '{"error":"forbidden: writeBackWriteId is set by the promotion workflow"}',
      // The guard's text in a different body shape.
      '{"message":"forbidden: promotionStatus is set by the promotion workflow"}',
      '{"error":"forbidden: promotionStatus is set by the promotion workflow","field":"promotionStatus"}',
      '["forbidden: promotionStatus is set by the promotion workflow"]',
      "forbidden: promotionStatus is set by the promotion workflow",
      // Leading and trailing whitespace: the matcher compares the exact body,
      // so a trim() on either side must not turn this into a match.
      '{"error":"forbidden: promotionStatus is set by the promotion workflow"}\n',
      '{"error":"forbidden: promotionStatus is set by the promotion workflow"}  ',
      '{"error":"forbidden: promotionStatus is set by the promotion workflow"}\r\n',
      ' {\"error\":\"forbidden: promotionStatus is set by the promotion workflow\"}',
    ]) {
      expect(authorityFieldRefused(403, body), body).toBeNull();
    }
  });
});
