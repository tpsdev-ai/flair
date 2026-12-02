/**
 * recall-provenance-stdio-1940.test.ts — the stdio MCP adapter renders a
 * memory's author and host-source citation (flair#1940 slice 3b).
 *
 * A FlairClient stand-in supplies the values the server returns; the
 * real-Harper counterpart is
 * test/integration/host-source-stdio-render-1940.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { STDIO_TOOL_HANDLERS } from "../src/adapter-tools.ts";
import { CITE_USAGE_NUDGE } from "../src/usage.ts";

const READER = "agent-a";
const TEAMMATE = "agent-b";
const DATE = "2026-12-01T00:00:00.000Z";
const META = `(type: session, durability: standard, created: ${DATE})`;
const POINTER = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };
const CITATION = "[via openclaw/run run-1a2b (unverified)]";

function ctxFor(memory: Record<string, unknown>) {
  return {
    flair: { url: "http://flair.invalid", memory } as any,
    agentId: READER,
    heartbeat: () => {},
    rememberTask: () => {},
  };
}

async function searchText(rows: Array<Record<string, unknown>>): Promise<string> {
  const ctx = ctxFor({ search: async () => rows });
  const res = await STDIO_TOOL_HANDLERS.memory_search({ query: "a note" }, ctx as any);
  return res.content[0].text;
}

async function getText(mem: Record<string, unknown>): Promise<string> {
  const ctx = ctxFor({ get: async () => mem });
  const res = await STDIO_TOOL_HANDLERS.memory_get({ id: "mem-1" }, ctx as any);
  return res.content[0].text;
}

function searchRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "mem-1", content: "a note", type: "session", createdAt: DATE, ...extra };
}

function getRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "mem-1",
    agentId: READER,
    content: "a note",
    type: "session",
    durability: "standard",
    createdAt: DATE,
    ...extra,
  };
}

describe("flair#1940 — stdio memory_search renders the author and citation", () => {
  test("own, unsourced: byte-identical to the pre-change line", async () => {
    const text = await searchText([searchRow({ author: READER })]);
    expect(text).toBe(`1. a note (2026-12-01, session, id:mem-1)\n\n${CITE_USAGE_NUDGE}`);
  });

  test("own, sourced: the citation follows the metadata", async () => {
    const text = await searchText([searchRow({ author: READER, hostSource: POINTER })]);
    expect(text).toBe(
      `1. a note (2026-12-01, session, id:mem-1) ${CITATION}\n\n${CITE_USAGE_NUDGE}`,
    );
  });

  test("teammate, withheld: the author and the withheld marker render", async () => {
    const text = await searchText([searchRow({ author: TEAMMATE, hostSource: "withheld" })]);
    expect(text).toBe(
      `1. [via agent-b] a note (2026-12-01, session, id:mem-1) [via withheld]\n\n${CITE_USAGE_NUDGE}`,
    );
  });

  test("teammate, pointer: authorship then content then the citation", async () => {
    const text = await searchText([searchRow({ author: TEAMMATE, hostSource: POINTER })]);
    expect(text).toBe(
      `1. [via agent-b] a note (2026-12-01, session, id:mem-1) ${CITATION}\n\n${CITE_USAGE_NUDGE}`,
    );
  });

  test("teammate whose author fails the rule: the fixed marker", async () => {
    const text = await searchText([searchRow({ author: "agent b" })]);
    expect(text).toBe(
      `1. [via another agent] a note (2026-12-01, session, id:mem-1)\n\n${CITE_USAGE_NUDGE}`,
    );
  });

  test("a pointer whose id carries ] or a newline renders no citation and no raw id", async () => {
    for (const id of ["run-1a2b]", "run-1a2b\nc4d"]) {
      const text = await searchText([
        searchRow({ author: TEAMMATE, hostSource: { ...POINTER, id } }),
      ]);
      expect(text).toBe(
        `1. [via agent-b] a note (2026-12-01, session, id:mem-1)\n\n${CITE_USAGE_NUDGE}`,
      );
      expect(text).not.toContain("run-1a2b");
      expect(text).not.toContain("[via openclaw");
    }
  });
});

describe("flair#1940 — stdio memory_get adds one provenance line", () => {
  test("own, unsourced: byte-identical to the pre-change text", async () => {
    expect(await getText(getRow())).toBe(`a note\n\n${META}`);
  });

  test("own, sourced: the citation is the added line", async () => {
    expect(await getText(getRow({ hostSource: POINTER }))).toBe(`a note\n\n${META}\n${CITATION}`);
  });

  test("teammate, withheld: both parts share the added line", async () => {
    expect(await getText(getRow({ agentId: TEAMMATE, hostSource: "withheld" }))).toBe(
      `a note\n\n${META}\n[via agent-b] [via withheld]`,
    );
  });

  test("teammate, pointer: both parts share the added line", async () => {
    expect(await getText(getRow({ agentId: TEAMMATE, hostSource: POINTER }))).toBe(
      `a note\n\n${META}\n[via agent-b] ${CITATION}`,
    );
  });

  test("teammate whose author fails the rule: the fixed marker", async () => {
    expect(await getText(getRow({ agentId: "agent b" }))).toBe(
      `a note\n\n${META}\n[via another agent]`,
    );
  });

  test("a pointer whose id carries ] or a newline renders no citation and no raw id", async () => {
    for (const id of ["run-1a2b]", "run-1a2b\nc4d"]) {
      const text = await getText(getRow({ agentId: TEAMMATE, hostSource: { ...POINTER, id } }));
      expect(text).toBe(`a note\n\n${META}\n[via agent-b]`);
      expect(text).not.toContain("run-1a2b");
      expect(text).not.toContain("[via openclaw");
    }
  });
});
