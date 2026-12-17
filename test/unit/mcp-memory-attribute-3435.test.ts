/**
 * mcp-memory-attribute-3435.test.ts — flair#3435 item 2.
 *
 * MCP tools call Memory in-process (`coll.post(record)`, `Cls.delete(id)`), so
 * the attribute-address refusal travels with the resource methods they call.
 * These cases pin that the tool hands the ambiguous value to the resource and
 * surfaces the resource's refusal unchanged.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { TOOLS, __setHandlers } from "../../resources/mcp-tools.ts";

const refusal = () => new Response(JSON.stringify({
  error: "memory_id_attribute_suffix",
  message: "Memory id must not address a declared Memory attribute.",
}), { status: 400, headers: { "content-type": "application/json" } });

const calls: string[] = [];
class FakeMemory {
  static async delete(id: unknown): Promise<unknown> {
    calls.push(`delete:${String(id)}`);
    return String(id).includes(".meta") ? refusal() : { deleted: true };
  }
  static async get(id: unknown): Promise<unknown> {
    return { id: String(id), agentId: "agent-a", content: "stored", createdAt: "2026-01-01T00:00:00.000Z" };
  }
  static async getResource(): Promise<unknown> {
    return {
      post: async (record: Record<string, unknown>) => {
        calls.push(`post:${String(record.supersedes)}`);
        return String(record.supersedes).includes(".meta") ? refusal() : { ...record, written: true };
      },
    };
  }
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  calls.length = 0;
});

describe("flair#3435 — MCP in-process Memory writes surface the attribute refusal", () => {
  test("memory_delete hands the id to Memory.delete and returns its refusal", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_delete.impl({ agentId: "agent-a", isAdmin: false }, { id: "m-1.meta" });
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(calls).toEqual(["delete:m-1.meta"]);
  });

  test("memory_update with preserveHistory hands the reference to Memory.post and returns its refusal", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_update.impl(
      { agentId: "agent-a", isAdmin: false },
      { id: "m-1.meta", content: "new text", preserveHistory: true },
    );
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(calls[0]).toBe("post:m-1.meta");
  });
});
