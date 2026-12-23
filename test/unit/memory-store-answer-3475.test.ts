/**
 * memory_store's answer shape — the native /mcp tool (flair#3475).
 *
 * The REST response keeps `deduplicated` and `matchedId`; the tool's answer
 * reports `written: true` and names a similar record in `similarTo` only when
 * the server reported a match with a non-empty id. These cases drive the
 * SHIPPED `TOOLS.memory_store.impl` with a capture double injected via
 * `__setHandlers` (never `mock.module` on `resources/Memory.ts`), so the answer
 * is the one a /mcp client receives.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { TOOLS, __setHandlers, type ResolvedAgent } from "../../resources/mcp-tools.ts";

const AGENT: ResolvedAgent = { agentId: "answer-shape-agent", isAdmin: false };

let serverAnswer: Record<string, unknown> = { id: "mem-new", written: true };

class FakeMemory {
  static async getResource(_target: any, _ctx: any, _options?: any) {
    return new FakeMemory();
  }
  async post(_body: any) {
    return serverAnswer;
  }
}

const restore = __setHandlers({ Memory: FakeMemory as any });
afterAll(() => restore());

beforeEach(() => {
  serverAnswer = { id: "mem-new", written: true };
});

describe("memory_store answer shape — native /mcp tool (flair#3475)", () => {
  const rows: Array<{ name: string; answer: Record<string, unknown>; similarTo?: string }> = [
    {
      name: "an ordinary fresh write",
      answer: { id: "mem-new", written: true, deduplicated: false },
    },
    {
      name: "deduplicated:false with an id",
      answer: { id: "mem-new", written: true, deduplicated: false, matchedId: "old" },
    },
    {
      name: "deduplicated as the string \"true\"",
      answer: { id: "mem-new", written: true, deduplicated: "true", matchedId: "old" },
    },
    {
      name: "matchedId as a number",
      answer: { id: "mem-new", written: true, deduplicated: true, matchedId: 7 },
    },
    {
      name: "matchedId as an empty string",
      answer: { id: "mem-new", written: true, deduplicated: true, matchedId: "" },
    },
    {
      name: "deduplicated:true with no matchedId",
      answer: { id: "mem-new", written: true, deduplicated: true },
    },
    {
      name: "the good match",
      answer: { id: "mem-new", written: true, deduplicated: true, matchedId: "old" },
      similarTo: "old",
    },
  ];

  for (const row of rows) {
    test(row.name, async () => {
      serverAnswer = row.answer;
      const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a note" });
      if (row.similarTo === undefined) expect(answer).not.toHaveProperty("similarTo");
      else expect(answer.similarTo).toBe(row.similarTo);
      expect(answer).not.toHaveProperty("deduplicated");
      expect(answer).not.toHaveProperty("matchedId");
      expect(answer.written).toBe(true);
      expect(answer.id).toBe(row.answer.id);
    });
  }

  test("a match keeps matchConfidence with both numbers", async () => {
    serverAnswer = {
      id: "mem-new",
      written: true,
      deduplicated: true,
      matchedId: "old",
      matchConfidence: { lexical: 0.91, cosine: 0.97 },
    };
    const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a note" });
    expect(answer).toStrictEqual({
      id: "mem-new",
      written: true,
      similarTo: "old",
      matchConfidence: { lexical: 0.91, cosine: 0.97 },
    });
  });

  test("a match with a server-side redaction keeps the count and the stored content", async () => {
    serverAnswer = {
      id: "mem-new",
      written: true,
      deduplicated: true,
      matchedId: "old",
      redactedValues: 1,
      stored: { content: "a [redacted] note" },
    };
    const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a SECRET note" });
    expect(answer).toStrictEqual({
      id: "mem-new",
      written: true,
      similarTo: "old",
      redactedValues: 1,
      content: "a [redacted] note",
    });
  });

  test("a redacted match without an id names no record and carries neither old field", async () => {
    serverAnswer = { id: "mem-new", written: true, deduplicated: true, redactedValues: 1, stored: { content: "a [redacted] note" } };
    const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a SECRET note" });
    expect(answer).toStrictEqual({ id: "mem-new", written: true, redactedValues: 1, content: "a [redacted] note" });
  });

  test("a withheld-content answer keeps contentWithheld:true", async () => {
    serverAnswer = { id: "mem-new", written: true, deduplicated: true, matchedId: "old", redactedValues: 2, stored: {} };
    const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a SECRET note" });
    expect(answer).toStrictEqual({
      id: "mem-new",
      written: true,
      similarTo: "old",
      redactedValues: 2,
      contentWithheld: true,
    });
  });

  test("an error answer is returned unchanged", async () => {
    serverAnswer = { error: "invalid_visibility", status: 400, message: "visibility must be \"private\" or \"shared\"" };
    const answer: any = await TOOLS.memory_store.impl(AGENT, { content: "a note" });
    expect(answer).toStrictEqual({
      error: "invalid_visibility",
      status: 400,
      message: "visibility must be \"private\" or \"shared\"",
    });
  });
});
