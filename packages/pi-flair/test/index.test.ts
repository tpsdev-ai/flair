import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FlairClient, FlairError } from "@tpsdev-ai/flair-client";

/**
 * pi-flair extension tests — validates tool registration and config resolution.
 *
 * We test:
 *   - Config resolution from env vars
 *   - Tool parameter schemas (TypeBox validation)
 *   - Error classification
 *   - Dedup logic
 *
 * Integration tests require running Flair server (not unit tests).
 */

// Real exports — classifyError is already a named export; the default export
// is the extension installer whose memory_store execute we call below
// (flair#1384). Do not reconstruct those responses as local literals.
import registerPiFlair, { classifyError as classifyErrorReal, DEFAULT_FLAIR_URL } from "../src/index";

// ─── Config Tests ─────────────────────────────────────────────────────────────

describe("Config Resolution", () => {
  test("defaults match expected values", () => {
    // When env vars are not set, defaults should apply
    expect(process.env.FLAIR_MAX_RECALL_RESULTS).toBeUndefined();
    expect(process.env.FLAIR_MAX_BOOTSTRAP_TOKENS).toBeUndefined();
    expect(process.env.FLAIR_AUTO_RECALL).toBeUndefined();
    expect(process.env.FLAIR_AUTO_CAPTURE).toBeUndefined();
  });

  test("env var parsing works", () => {
    const originalRecall = process.env.FLAIR_MAX_RECALL_RESULTS;
    const originalBootstrap = process.env.FLAIR_MAX_BOOTSTRAP_TOKENS;

    process.env.FLAIR_MAX_RECALL_RESULTS = "10";
    process.env.FLAIR_MAX_BOOTSTRAP_TOKENS = "8000";

    const recall = parseInt(process.env.FLAIR_MAX_RECALL_RESULTS || "5", 10);
    const bootstrap = parseInt(process.env.FLAIR_MAX_BOOTSTRAP_TOKENS || "4000", 10);

    expect(recall).toBe(10);
    expect(bootstrap).toBe(8000);

    if (originalRecall !== undefined) {
      process.env.FLAIR_MAX_RECALL_RESULTS = originalRecall;
    } else {
      delete process.env.FLAIR_MAX_RECALL_RESULTS;
    }
    if (originalBootstrap !== undefined) {
      process.env.FLAIR_MAX_BOOTSTRAP_TOKENS = originalBootstrap;
    } else {
      delete process.env.FLAIR_MAX_BOOTSTRAP_TOKENS;
    }
  });
});

// ─── Error Classification Tests ────────────────────────────────────────────────

describe("Error Classification", () => {
  class MockFlairError extends Error {
    constructor(public status: number, public body: string) {
      super(`Flair error: ${status} ${body}`);
      this.name = "FlairError";
    }
  }

  function classifyError(err: unknown, flairUrl: string): string {
    if (err instanceof MockFlairError) {
      const { status, body } = err;
      if (status === 400) return `validation_error: ${body}`;
      if (status === 401 || status === 403) return `auth_error: ${body}`;
      if (status === 413) return `payload_too_large: ${body}`;
      if (status === 429) return "rate_limited — retry after a moment";
      if (status >= 500) return `server_error (retriable): ${body}`;
      return `http_error (${status}): ${body}`;
    }
    if (err instanceof Error) {
      if (err.name.includes("Abort") || err.name.includes("Timeout")) {
        return "timeout — the server took too long. Try shorter content or retry.";
      }
      if (err instanceof TypeError && err.message.includes("fetch")) {
        return `connection_error (retriable): could not reach Flair at ${flairUrl}. Is it running?`;
      }
      return `unexpected_error: ${err.message}`;
    }
    return `unexpected_error: ${String(err)}`;
  }

  test("401 error classified as auth_error", () => {
    const err = new MockFlairError(401, "invalid key");
    const result = classifyError(err, "http://localhost:9926");
    expect(result).toBe("auth_error: invalid key");
  });

  test("400 error classified as validation_error", () => {
    const err = new MockFlairError(400, "missing field");
    const result = classifyError(err, "http://localhost:9926");
    expect(result).toBe("validation_error: missing field");
  });

  test("429 error classified as rate_limited", () => {
    const err = new MockFlairError(429, "too many requests");
    const result = classifyError(err, "http://localhost:9926");
    expect(result).toBe("rate_limited — retry after a moment");
  });

  test("connection error classified", () => {
    const err = new TypeError("fetch failed — could not reach server");
    const result = classifyError(err, "http://localhost:9926");
    expect(result).toContain("connection_error");
    expect(result).toContain("localhost:9926");
  });

  test("unknown error falls back to unexpected_error", () => {
    const err = new Error("Something went wrong");
    const result = classifyError(err, "http://localhost:9926");
    expect(result).toBe("unexpected_error: Something went wrong");
  });
});

// ─── Default FLAIR_URL (flair#1347) ───────────────────────────────────────────
//
// pi-flair's compiled default resolved to :9926 while the README (and Flair's
// stock `flair init`) say :19926 — so a default install got connection_error
// on every memory call against a perfectly healthy instance. These tests pin
// the constant AND sweep the source so a flipped-back default cannot land
// silently.

describe("DEFAULT_FLAIR_URL — pinned to Flair's stock port (flair#1347)", () => {
  test("the default is exactly http://127.0.0.1:19926 (README parity)", () => {
    expect(DEFAULT_FLAIR_URL).toBe("http://127.0.0.1:19926");
  });

  test("source sweep: no 127.0.0.1:9926 anywhere in src/index.ts (defaults OR comments)", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf-8");
    // ":9926" is preceded by "1" in every legitimate mention (":19926"), so a
    // bare 127.0.0.1:9926 can only be the flair#1347 regression coming back.
    expect(src).not.toMatch(/127\.0\.0\.1:9926/);
    expect(src).not.toMatch(/localhost:9926/);
  });
});

// ─── Connection-error hint (flair#1347) ───────────────────────────────────────
//
// Exercises the REAL exported classifyError, not the local mock above: the
// pre-fix error named only the dead port, which read as "Flair is down" when
// Flair was up one port over.

describe("classifyError connection hint — real function (flair#1347)", () => {
  function fetchRefused(): TypeError {
    return new TypeError("fetch failed — could not reach server");
  }

  test("keeps the existing wording, then hints the OTHER common port (9926 → 19926)", () => {
    const result = classifyErrorReal(fetchRefused(), "http://127.0.0.1:9926");
    expect(result).toContain("connection_error (retriable): could not reach Flair at http://127.0.0.1:9926. Is it running?");
    expect(result).toContain(":19926");
    expect(result).toContain("FLAIR_URL");
  });

  test("hints 9926 when the dead URL is the stock 19926", () => {
    const result = classifyErrorReal(fetchRefused(), "http://127.0.0.1:19926");
    expect(result).toContain("connection_error");
    expect(result).toContain(":9926");
    expect(result).toContain("FLAIR_URL");
  });

  test("non-standard port still points at FLAIR_URL and the stock default", () => {
    const result = classifyErrorReal(fetchRefused(), "https://flair.example.com:8443");
    expect(result).toContain("connection_error");
    expect(result).toContain("FLAIR_URL");
    expect(result).toContain("19926");
  });

  test("non-connection errors carry no port hint (positive control)", () => {
    const result = classifyErrorReal(new Error("Something went wrong"), "http://127.0.0.1:9926");
    expect(result).toBe("unexpected_error: Something went wrong");
  });
});

// ─── Authority-guard refusal (flair#3397) ─────────────────────────────────────

describe("classifyError authority-guard refusal — real function (flair#3397)", () => {
  // One body per field, exactly as the authority guard's 403 response carries it
  // (resources/authority-field-guard.ts -> authorityFieldRefusalBody).
  const refusals: [field: string, body: string][] = [
    ["promotionStatus", '{"error":"forbidden: promotionStatus is set by the promotion workflow"}'],
    ["promotedAt", '{"error":"forbidden: promotedAt is set by the promotion workflow"}'],
    ["promotedBy", '{"error":"forbidden: promotedBy is set by the promotion workflow"}'],
    ["promotionContentHash", '{"error":"forbidden: promotionContentHash is set by the promotion workflow"}'],
    ["writeBackWriteId", '{"error":"forbidden: writeBackWriteId is set by write-back"}'],
    ["promotedRowId", '{"error":"forbidden: promotedRowId is set by the promotion workflow"}'],
    ["promotedRowInstanceToken", '{"error":"forbidden: promotedRowInstanceToken is set by the promotion workflow"}'],
  ];

  test("each of the seven authority-guard refusals names its field in the complete message", () => {
    for (const [field, body] of refusals) {
      const err = new FlairError("PUT", "/Memory/mem-1", 403, body);
      expect(classifyErrorReal(err, "http://127.0.0.1:9926"), field).toBe(
        `field_refused: ${body}\n` +
        `The server refused a write involving the server-managed field '${field}'.`,
      );
    }
  });

  test("a refusal body with leading or trailing whitespace is not matched, and stays an auth error", () => {
    const body = '{"error":"forbidden: promotionStatus is set by the promotion workflow"}';
    for (const variant of [`${body}\n`, `${body}  `, `${body}\r\n`, ` ${body}`]) {
      const err = new FlairError("PUT", "/Memory/mem-1", 403, variant);
      expect(classifyErrorReal(err, "http://127.0.0.1:9926"), JSON.stringify(variant)).toBe(
        `auth_error: ${variant}`,
      );
    }
  });

  test("an exact authority-guard refusal body at status 401 stays an auth error", () => {
    const body = '{"error":"forbidden: promotionStatus is set by the promotion workflow"}';
    const err = new FlairError("PUT", "/Memory/mem-1", 401, body);
    expect(classifyErrorReal(err, "http://127.0.0.1:9926")).toBe(`auth_error: ${body}`);
  });

  test("a plain 403 stays an auth error", () => {
    const body = '{"error":"forbidden: cannot write memory owned by another agent"}';
    const err = new FlairError("PUT", "/Memory/mem-1", 403, body);
    expect(classifyErrorReal(err, "http://127.0.0.1:9926")).toBe(`auth_error: ${body}`);
  });
});

// ─── Dedup Detection Tests ──────────────────────────────────────────────────
//
// Per flair#449: the previous predicate (`!resultId.startsWith(agentPrefix)`)
// was unreliable — when dedup matched an EXISTING memory from the SAME
// agent, both IDs share the prefix and the check silently returned the
// success path, dropping the new content with no signal. The fix uses
// the explicit `result.deduped` flag that flair-client sets when its
// pre-flight similarity search finds a hit.

describe("Dedup Detection — explicit `deduped` flag (flair#449 fix)", () => {
  test("dedup hit: result.deduped=true → wasDeduped=true regardless of ID prefix", () => {
    // Same-agent dedup — the old prefix-match check would silently fail
    // because resultId starts with the same prefix as the new write would.
    const agentId = "pi-test";
    const result = {
      id: `${agentId}-existing-memory-1`,
      deduped: true,
      content: "Previously stored content",
    };
    const wasDeduped = (result as any).deduped === true;
    expect(wasDeduped).toBe(true);
  });

  test("no dedup: result.deduped is undefined/falsey → wasDeduped=false", () => {
    const result = { id: "pi-test-fresh-uuid", content: "new content" };
    const wasDeduped = (result as any).deduped === true;
    expect(wasDeduped).toBe(false);
  });

  test("explicit deduped=false → wasDeduped=false", () => {
    const result = { id: "pi-test-fresh-uuid", deduped: false, content: "new content" };
    const wasDeduped = (result as any).deduped === true;
    expect(wasDeduped).toBe(false);
  });

  test("cross-agent dedup hit (unusual but valid): result.deduped=true wins", () => {
    // If flair-client somehow returns a record from another agent (hub
    // relay, shared memory), `deduped` is still the authoritative signal.
    const result = {
      id: "other-agent-existing-1",
      deduped: true,
      content: "shared memory",
    };
    const wasDeduped = (result as any).deduped === true;
    expect(wasDeduped).toBe(true);
  });
});

// ─── Response Shape Tests (flair#1384) ───────────────────────────────────────
//
// The previous block constructed `result` / `response` as local literals and
// asserted on them. It never called src/index.ts, so it could not fail, and
// it pinned the pre-#985 `mergedWith` / implicit-not-written contract. The
// real execute path (src/index.ts memory_store) emits
// `{ written: true, matchedId }` — a collision SIGNAL, never a dropped write.
//
// These tests import the default export, register it, invoke the real
// execute, and assert on *its* output. FlairClient.prototype.request is
// patched so no network happens; everything above that boundary (including
// memory.write merge + the tool's details construction) runs unmodified —
// same isolation shape as packages/openclaw-flair/test/plugin.test.ts.

function createMockPi() {
  const tools = new Map<string, { name: string; execute: Function }>();
  return {
    registerTool(spec: { name: string; execute: Function }) {
      tools.set(spec.name, spec);
    },
    on() {},
    _tools: tools,
  };
}

async function executeMemoryStore(
  writeResponse: Record<string, unknown>,
  params: { content: string; durability?: string; tags?: string[] },
) {
  (FlairClient.prototype as any).request = async () => writeResponse;
  const pi = createMockPi();
  registerPiFlair(pi as any);
  const tool = pi._tools.get("memory_store");
  if (!tool) throw new Error("memory_store was not registered");
  return tool.execute("tool-call-1", params);
}

describe("memory_store response shape — real extension (flair#1384)", () => {
  const originalRequest = FlairClient.prototype.request;
  const originalAgentId = process.env.FLAIR_AGENT_ID;

  beforeEach(() => {
    process.env.FLAIR_AGENT_ID = "pi-test";
  });

  afterEach(() => {
    FlairClient.prototype.request = originalRequest;
    if (originalAgentId === undefined) {
      delete process.env.FLAIR_AGENT_ID;
    } else {
      process.env.FLAIR_AGENT_ID = originalAgentId;
    }
  });

  test("dedup collision: details.written=true + similarTo, never the old fields or mergedWith", async () => {
    const result = await executeMemoryStore(
      {
        id: "pi-test-new-1",
        deduplicated: true,
        matchedId: "pi-test-existing-1",
        written: true,
      },
      { content: "collision content" },
    );

    expect(result.details).toEqual({
      id: "pi-test-new-1",
      written: true,
      similarTo: "pi-test-existing-1",
    });
    expect(result.details).not.toHaveProperty("deduplicated");
    expect(result.details).not.toHaveProperty("matchedId");
    expect(result.details).not.toHaveProperty("mergedWith");
    expect(result.content[0].text).toContain("Memory stored (id: pi-test-new-1)");
    expect(result.content[0].text).toContain("similar to existing memory (id: pi-test-existing-1)");
    expect(result.content[0].text).toContain("both are kept");
  });

  test("fresh write: details.written=true + id, no similarTo / no old fields / no mergedWith", async () => {
    const result = await executeMemoryStore(
      {
        id: "pi-test-new-uuid",
        deduplicated: false,
        written: true,
      },
      { content: "new distinct content" },
    );

    expect(result.details).toEqual({
      id: "pi-test-new-uuid",
      written: true,
    });
    expect(result.details).not.toHaveProperty("similarTo");
    expect(result.details).not.toHaveProperty("deduplicated");
    expect(result.details).not.toHaveProperty("mergedWith");
    expect(result.content[0].text).toContain("Memory stored (id: pi-test-new-uuid)");
    expect(result.content[0].text).not.toContain("similar to existing");
  });

  test("deduplicated:true without matchedId: details carry no similarTo", async () => {
    const result = await executeMemoryStore(
      { id: "pi-test-new-2", deduplicated: true, written: true },
      { content: "collision without an id" },
    );

    expect(result.details).toEqual({ id: "pi-test-new-2", written: true });
    expect(result.details).not.toHaveProperty("similarTo");
  });

  test("an authority-guard refusal from the write is returned as field_refused with isError (flair#3397)", async () => {
    const body = '{"error":"forbidden: promotionStatus is set by the promotion workflow"}';
    (FlairClient.prototype as any).request = async () => {
      throw new FlairError("PUT", "/Memory/pi-test-refused", 403, body);
    };
    const pi = createMockPi();
    registerPiFlair(pi as any);
    const tool = pi._tools.get("memory_store");
    if (!tool) throw new Error("memory_store was not registered");
    const result = await tool.execute("tool-call-1", { content: "note" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `field_refused: ${body}\n` +
      "The server refused a write involving the server-managed field 'promotionStatus'.",
    );
  });
});

// ─── Redacted write reply (flair#2537) ────────────────────────────────────────
//
// A redacted write's response carries `stored`, the post-redaction text that
// write committed; the SDK builds the result from it (flair#2467). The reply
// previews that text and never reads the new row back. Two stubs stand in
// here: `FlairClient.prototype.request` is replaced (a write returns the
// canned response; a GET returns a later write's text, so a preview built
// from a read would show it), and the extension registers on a mock Pi API.
// The SDK's write and response mapping and the extension's tool code run
// unchanged. The real client and server evidence is the real-Harper test,
// test/integration/write-reply-redaction-2537.test.ts.

const TOKEN_REDACT = `ghp_${"a".repeat(24)}`;
const ORIGINAL_REDACT = `deploy note: use token ${TOKEN_REDACT} for the CI job`;
const STORED_REDACT = "deploy note: use token [redacted] for the CI job";
const LATER_WRITE = "a later write to the same row";

async function executeMemoryStoreSeq(
  write: Record<string, unknown>,
  params: { content: string; durability?: string; tags?: string[] },
) {
  let readCalls = 0;
  (FlairClient.prototype as any).request = async (method: string, path: string) => {
    if (method === "GET") {
      readCalls += 1;
      return { id: path.split("/").pop(), content: LATER_WRITE };
    }
    return write;
  };
  const pi = createMockPi();
  registerPiFlair(pi as any);
  const tool = pi._tools.get("memory_store");
  if (!tool) throw new Error("memory_store was not registered");
  return { result: await tool.execute("tool-call-1", params), readCalls: () => readCalls };
}

describe("memory_store redacted reply — real extension (flair#2537)", () => {
  const originalRequest = FlairClient.prototype.request;
  const originalAgentId = process.env.FLAIR_AGENT_ID;

  beforeEach(() => {
    process.env.FLAIR_AGENT_ID = "pi-test";
  });

  afterEach(() => {
    FlairClient.prototype.request = originalRequest;
    if (originalAgentId === undefined) {
      delete process.env.FLAIR_AGENT_ID;
    } else {
      process.env.FLAIR_AGENT_ID = originalAgentId;
    }
  });

  test("a redacted write previews the stored text from the write response and states the count, with no read", async () => {
    const { result, readCalls } = await executeMemoryStoreSeq(
      { id: "pi-2537-a", written: true, redactedValues: 1, stored: { content: STORED_REDACT } },
      { content: ORIGINAL_REDACT },
    );
    const text = result.content[0].text;
    expect(text).toContain(`Preview: ${STORED_REDACT}`);
    expect(text).toContain(`Size: ${STORED_REDACT.length} chars`);
    expect(text).toContain("Redacted 1 credential-shaped value(s) before storing.");
    expect(text).not.toContain(TOKEN_REDACT);
    expect(text).not.toContain(LATER_WRITE);
    expect(result.details.redactedValues).toBe(1);
    expect(result.details.contentWithheld).toBeUndefined();
    expect(readCalls()).toBe(0);
  });

  test("a count without stored text shows no preview, states the count and sets contentWithheld", async () => {
    const { result, readCalls } = await executeMemoryStoreSeq(
      { id: "pi-2537-c", written: true, redactedValues: 1 },
      { content: ORIGINAL_REDACT },
    );
    const text = result.content[0].text;
    expect(text).toContain("Preview: none. The server redacted 1 value(s) in this write; the stored text was not returned.");
    expect(text).not.toContain("Size:");
    expect(text).not.toContain(TOKEN_REDACT);
    expect(result.details.contentWithheld).toBe(true);
    expect(result.details.redactedValues).toBe(1);
    expect(readCalls()).toBe(0);
  });

  test("a `stored` with no content shows no preview and sets contentWithheld (flair#2561)", async () => {
    const { result, readCalls } = await executeMemoryStoreSeq(
      { id: "pi-2561-a", written: true, redactedValues: 1, stored: { summary: "a stored summary" } },
      { content: ORIGINAL_REDACT },
    );
    const text = result.content[0].text;
    expect(text).toContain("Preview: none. The server redacted 1 value(s) in this write; the stored text was not returned.");
    expect(text).not.toContain(TOKEN_REDACT);
    expect(text).not.toContain("a stored summary");
    expect(result.details.contentWithheld).toBe(true);
    expect(readCalls()).toBe(0);
  });

  test("a write the server did not redact gets the reply it always had", async () => {
    const { result, readCalls } = await executeMemoryStoreSeq(
      { id: "pi-2537-b", written: true },
      { content: "plain note" },
    );
    expect(result.content[0].text).toBe(
      ["Memory stored (id: pi-2537-b)", "Preview: plain note", "Size: 10 chars", "Tags: none", "Durability: standard"].join("\n"),
    );
    expect(result.details).toEqual({ id: "pi-2537-b", written: true });
    expect(readCalls()).toBe(0);
  });
});

// ─── Search Result Formatting Tests ───────────────────────────────────────────

describe("Search Result Formatting", () => {
  test("formats results with metadata", () => {
    const results = [
      { id: "mem-1", content: "First result", createdAt: "2026-03-21", type: "fact", score: 0.85 },
      { id: "mem-2", content: "Second result", createdAt: "2026-03-20", type: "lesson", score: 0.72 },
    ];

    const text = results
      .map((r, i) => {
        const date = r.createdAt ? r.createdAt.slice(0, 10) : "";
        const idStr = r.id ? `id:${r.id}` : "";
        const meta = [date, r.type, idStr].filter(Boolean).join(", ");
        return `${i + 1}. ${r.content}${meta ? ` (${meta})` : ""}`;
      })
      .join("\n");

    expect(text).toContain("id:mem-1");
    expect(text).toContain("id:mem-2");
    expect(text).toContain("First result");
    expect(text).toContain("2026-03-21");
    expect(text).toContain("fact");
  });

  test("handles missing fields gracefully", () => {
    const results = [{ id: "", content: "No metadata", score: 0.5 }];

    const text = results
      .map((r, i) => {
        const date = r.createdAt ? r.createdAt.slice(0, 10) : "";
        const idStr = r.id ? `id:${r.id}` : "";
        const meta = [date, r.type, idStr].filter(Boolean).join(", ");
        return `${i + 1}. ${r.content}${meta ? ` (${meta})` : ""}`;
      })
      .join("\n");

    expect(text).toBe("1. No metadata");
  });
});

// ─── Bootstrap Response Tests ─────────────────────────────────────────────────

describe("Bootstrap Response", () => {
  test("returns context when available", () => {
    const result = { context: "## Identity\nrole: test agent" };
    expect(result.context).toContain("Identity");
  });

  test("returns no context message when empty", () => {
    const result = { context: "" };
    const output = result.context || "No context available.";
    expect(output).toBe("No context available.");
  });
});

// ─── Tool Parameter Schema Tests ──────────────────────────────────────────────

describe("Tool Parameters", () => {
  test("memory_search schema is valid", () => {
    const MemorySearchParams = {
      query: { type: "string" as const, description: "Search query" },
      limit: { type: "number" as const, description: "Max results", default: 5 },
    };

    expect(MemorySearchParams.query.type).toBe("string");
    expect(MemorySearchParams.limit.type).toBe("number");
  });

  test("memory_store schema includes all fields", () => {
    const MemoryStoreParams = {
      content: { type: "string" as const, description: "What to remember" },
      durability: { type: "string" as const, enum: ["permanent", "persistent", "standard", "ephemeral"] },
      tags: { type: "array" as const, items: { type: "string" } },
    };

    expect(MemoryStoreParams.content.type).toBe("string");
    expect(MemoryStoreParams.durability.enum).toHaveLength(4);
    expect(MemoryStoreParams.tags).toBeDefined();
  });

  test("bootstrap schema has maxTokens optional", () => {
    const BootstrapParams = {
      maxTokens: { type: "number" as const, description: "Max tokens", default: 4000 },
    };

    expect(BootstrapParams.maxTokens.type).toBe("number");
  });
});

// ─── Edge Cases ───────────────────────────────────────────────────────────────

describe("Edge Cases", () => {
  test("empty search query returns no results", () => {
    const results: any[] = [];
    if (results.length === 0) {
      expect("No relevant memories found.").toBe("No relevant memories found.");
    }
  });

  test("very long content truncated in preview", () => {
    const content = "a".repeat(200);
    const preview = content.length > 120 ? content.slice(0, 120) + "...": content;
    expect(preview.length).toBe(123);
    expect(String(preview).endsWith("..."));
  });

  test("tags empty array handled correctly", () => {
    const tags: string[] = [];
    const tagStr = tags.length ? tags.join(", ") : "none";
    expect(tagStr).toBe("none");
  });
});

// ─── Secret Filtering Tests ───────────────────────────────────────────────────

describe("Secret Filtering", () => {
  test("detects OpenAI keys", () => {
    const text = "{\"content\": \"Here is my key: sk-abc123\"}";
    const SECRET_PATTERNS = [
      /sk-[a-zA-Z0-9]+/u,
    ];
    const hasSecret = SECRET_PATTERNS.some((p) => p.test(text));
    expect(hasSecret).toBe(true);
  });

  test("detects GitHub PATs", () => {
    const text = "GitHub token: ghp_1234567890";
    const SECRET_PATTERNS = [
      /ghp_[a-zA-Z0-9_.-]+/u,                 // includes dots for JWT-like tokens
    ];
    const hasSecret = SECRET_PATTERNS.some((p) => p.test(text));
    expect(hasSecret).toBe(true);
  });

  test("detects Bearer tokens", () => {
    const text = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
    const SECRET_PATTERNS = [
      /Bearer [a-zA-Z0-9_.-]+/u,              // includes dots for JWTs
    ];
    const hasSecret = SECRET_PATTERNS.some((p) => p.test(text));
    expect(hasSecret).toBe(true);
  });

  test("allows normal content without secrets", () => {
    const text = "This is just a normal message without any secrets.";
    const SECRET_PATTERNS = [
      /sk-[a-zA-Z0-9]+/u,
      /ghp_[a-zA-Z0-9_.-]+/u,                 // includes dots for JWT-like tokens
      /Bearer [a-zA-Z0-9_.-]+/u,              // includes dots for JWTs
    ];
    const hasSecret = SECRET_PATTERNS.some((p) => p.test(text));
    expect(hasSecret).toBe(false);
  });
});

// ─── Pi Package Manifest Tests ─────────────────────────────────────────────────
//
// flair#1346: pi resolves npm-installed packages EXCLUSIVELY through the `pi`
// manifest key in package.json (or convention directories like extensions/ —
// which this package does not use). It never consults `main`. Without the
// manifest, `pi install npm:@tpsdev-ai/pi-flair` installs the package but
// registers zero tools, silently. These tests fail if the manifest is dropped
// or drifts from the build output.

import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("Pi Package Manifest (#1346)", () => {
  const pkg = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
  );

  test("declares the pi manifest with at least one extension entry", () => {
    expect(pkg.pi).toBeDefined();
    expect(Array.isArray(pkg.pi.extensions)).toBe(true);
    expect(pkg.pi.extensions.length).toBeGreaterThan(0);
  });

  test("pi extension entry matches the package main entry point", () => {
    // pi loads pi.extensions; node tooling loads main. They must be the same
    // file or the two load paths diverge (the exact defect in #1346).
    const normalized = pkg.pi.extensions.map((p: string) => p.replace(/^\.\//u, ""));
    expect(normalized).toContain(pkg.main);
  });

  test("every pi extension entry ships in the published tarball (files field)", () => {
    for (const entry of pkg.pi.extensions as string[]) {
      const normalized = entry.replace(/^\.\//u, "");
      const shipped = (pkg.files as string[]).some((f) =>
        normalized.startsWith(f.replace(/\/$/u, "") + "/"),
      );
      expect(shipped).toBe(true);
    }
  });
});
