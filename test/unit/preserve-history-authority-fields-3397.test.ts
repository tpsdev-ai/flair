/**
 * flair#3397 — memory.update(..., { preserveHistory: true }) copied the
 * server's authority fields onto the new record, the server refused the
 * write, and the MCP error text blamed the signing key.
 *
 * The client's strip list and the server guard must be the same list, the
 * new record the client sends must pass the real guard, and the client must
 * read the refused field out of the guard's 403 body.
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

    const client = new FlairClient({ agentId: "agent-a", url: "http://127.0.0.1:1" });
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

describe("flair#3397 — the client reads the field out of the real guard's refusal", () => {
  test("each guarded field's 403 body yields that field", async () => {
    for (const field of AUTHORITY_FIELDS.Memory) {
      const refusal = await guardAuthorityFields(() => undefined, { [field]: "forged" }, "Memory");
      expect(refusal?.status).toBe(403);
      expect(authorityFieldRefused(await refusal!.text())).toBe(field);
    }
  });

  test("other 403 bodies yield no field", () => {
    for (const body of ['{"error":"forbidden"}', "forbidden", "", "null", '{"error":"forbidden: visibility is set by the owner or an admin"}']) {
      expect(authorityFieldRefused(body), body).toBeNull();
    }
  });
});
