/**
 * mcp-memory-attribute-3435.test.ts — flair#3435 item 2.
 *
 * MCP tools call Memory in-process (`coll.post(record)`, `Cls.delete(id)`).
 * `memory_delete` and `memory_update` with `preserveHistory: true` delegate to
 * Memory.delete / Memory.post and surface their refusal; `memory_update`
 * (default), `memory_basement` and `memory_restore` refuse the caller's id
 * before any read or PUT.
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
    calls.push(`get:${String(id)}`);
    return { id: String(id), agentId: "agent-a", content: "stored", createdAt: "2026-01-01T00:00:00.000Z" };
  }
  static async put(record: Record<string, unknown>): Promise<unknown> {
    calls.push(`put:${String(record.id)}`);
    return { ...record, written: true };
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
    expect(calls).toEqual(["get:m-1.meta", "post:m-1.meta"]);
  });

  test("memory_update without preserveHistory refuses before any read or PUT", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_update.impl(
      { agentId: "agent-a", isAdmin: false },
      { id: "m-1.meta", content: "new text" },
    );
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(calls).toEqual([]);
  });

  test("memory_update with an ordinary id still reads then PUTs the same row (control)", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_update.impl(
      { agentId: "agent-a", isAdmin: false },
      { id: "m-1", content: "new text" },
    );
    expect(result?.error).toBeUndefined();
    expect(result?.written).toBe(true);
    expect(calls).toEqual(["get:m-1", "put:m-1"]);
  });

  test("memory_basement refuses before any read or PUT", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_basement.impl({ agentId: "agent-a", isAdmin: false }, { id: "m-1.meta" });
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(calls).toEqual([]);
  });

  test("memory_basement with an ordinary id still reads then PUTs (control)", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_basement.impl({ agentId: "agent-a", isAdmin: false }, { id: "m-1" });
    expect(result?.error).toBeUndefined();
    expect(calls).toEqual(["get:m-1", "put:m-1"]);
  });

  test("memory_restore refuses before any read or PUT", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_restore.impl({ agentId: "agent-a", isAdmin: false }, { id: "m-1.meta" });
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(calls).toEqual([]);
  });

  test("memory_restore with an ordinary id still reads then PUTs (control)", async () => {
    restore = __setHandlers({ Memory: FakeMemory });
    const result: any = await TOOLS.memory_restore.impl({ agentId: "agent-a", isAdmin: false }, { id: "m-1" });
    expect(result?.error).toBeUndefined();
    expect(calls).toEqual(["get:m-1", "put:m-1"]);
  });
});
