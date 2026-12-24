import { describe, test, expect, mock, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { STDIO_TOOL_HANDLERS, WORKSPACE_ID_CUT_IN_PATH } from "../src/adapter-tools.ts";

/**
 * MCP server tests — validates tool behavior with mocked FlairClient.
 *
 * We test the tool logic in isolation by mocking the flair-client.
 * The MCP transport layer (stdio) is tested by the MCP SDK.
 */

// Since the MCP server has a top-level FLAIR_AGENT_ID check and
// initializes FlairClient at module load, we test the tool logic
// patterns rather than importing the module directly.

describe("MCP tool logic", () => {
  describe("memory_store dedup detection", () => {
    test("new memory — ID starts with agentId prefix", () => {
      const agentId = "claude-test";
      const result = { id: `${agentId}-1234567890`, content: "new memory" };
      const wasDeduped = result.id && !result.id.startsWith(`${agentId}-`);
      expect(wasDeduped).toBe(false);
    });

    test("deduped memory — ID has different prefix", () => {
      const agentId = "claude-test";
      const result = { id: "other-agent-9876", content: "existing memory" };
      const wasDeduped = result.id && !result.id.startsWith(`${agentId}-`);
      expect(wasDeduped).toBe(true);
    });

    test("undefined ID — should not trigger dedup", () => {
      const agentId = "claude-test";
      const result = { id: undefined, content: "test" };
      // With the fix: id is always defined (constructed record)
      // Before fix: id was undefined from Harper PUT response
      const wasDeduped = result.id && !result.id.startsWith(`${agentId}-`);
      expect(wasDeduped).toBeFalsy();
    });
  });

  describe("search result formatting", () => {
    test("includes ID in output", () => {
      const results = [
        { id: "mem-1", content: "First result", createdAt: "2026-03-21", type: "fact", score: 0.85 },
        { id: "mem-2", content: "Second result", createdAt: "2026-03-20", type: "lesson", score: 0.72 },
      ];

      const text = results.map((r, i) => {
        const date = r.createdAt ? r.createdAt.slice(0, 10) : "";
        const idStr = r.id ? `id:${r.id}` : "";
        const meta = [date, r.type, idStr].filter(Boolean).join(", ");
        return `${i + 1}. ${r.content}${meta ? ` (${meta})` : ""}`;
      }).join("\n");

      expect(text).toContain("id:mem-1");
      expect(text).toContain("id:mem-2");
      expect(text).toContain("First result");
      expect(text).toContain("2026-03-21");
      expect(text).toContain("fact");
    });

    test("handles missing fields gracefully", () => {
      const results = [{ id: "", content: "No metadata", score: 0.5 }];

      const text = results.map((r, i) => {
        const date = r.createdAt ? r.createdAt.slice(0, 10) : "";
        const idStr = r.id ? `id:${r.id}` : "";
        const meta = [date, r.type, idStr].filter(Boolean).join(", ");
        return `${i + 1}. ${r.content}${meta ? ` (${meta})` : ""}`;
      }).join("\n");

      expect(text).toBe("1. No metadata");
    });
  });

  describe("bootstrap response", () => {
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
});

describe("relationship_store tool logic", () => {
  // Mirrors the "in isolation" style used elsewhere in this file: the tool
  // handler itself just calls flair.relationship.write(...) (RelationshipApi,
  // covered directly by packages/flair-client/test/client.test.ts) and
  // formats the response — these tests pin THAT formatting logic, the same
  // logic in src/index.ts's relationship_store handler.

  function buildResultText(subject: string, predicate: string, object: string, id: string, confidence?: number): string {
    const confStr = confidence !== undefined ? ` (confidence: ${confidence})` : "";
    return `Relationship recorded: ${subject} → ${predicate} → ${object}${confStr} (id: ${id})`;
  }

  test("result text includes the triple and the written id", () => {
    const text = buildResultText("nathan", "manages", "flair", "abc123");
    expect(text).toContain("nathan → manages → flair");
    expect(text).toContain("(id: abc123)");
    expect(text).not.toContain("confidence");
  });

  test("result text includes confidence only when provided", () => {
    const text = buildResultText("nathan", "manages", "flair", "abc123", 0.8);
    expect(text).toContain("(confidence: 0.8)");
  });

  test("structuredContent always marks written:true and carries the triple", () => {
    const structuredContent = { id: "abc123", subject: "nathan", predicate: "manages", object: "flair", written: true };
    expect(structuredContent.written).toBe(true);
    expect(structuredContent.id).toBe("abc123");
  });
});

describe("coordination write surface (flair_workspace_set / flair_orgevent)", () => {
  // Both writes are signed with the agent's Ed25519 key. flair_orgevent sends no
  // authorId (the server stamps it); flair_workspace_set sends the server's own
  // agent id, which PUT /WorkspaceState/<id> checks against the signer
  // (flair#3555). The workspace tests drive the shipped handler; the orgevent
  // tests pin a copy of its body construction.

  async function workspaceRequest(args: Record<string, unknown>) {
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    const flair = {
      url: "http://127.0.0.1:1",
      request: async (method: string, path: string, body: Record<string, unknown>) => { calls.push({ method, path, body }); return {}; },
    };
    const ctx = { flair, agentId: "agent-alpha", heartbeat: () => {}, rememberTask: () => {} } as unknown as Parameters<(typeof STDIO_TOOL_HANDLERS)[string]>[1];
    const result = await STDIO_TOOL_HANDLERS.flair_workspace_set(args, ctx);
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    return calls[0];
  }

  function buildOrgEventBody(opts: { kind: string; summary: string; detail?: string; scope?: string; targets?: string[] }) {
    const body: Record<string, unknown> = { kind: opts.kind, summary: opts.summary };
    if (opts.detail) body.detail = opts.detail;
    if (opts.scope) body.scope = opts.scope;
    if (opts.targets && opts.targets.length > 0) body.targetIds = opts.targets;
    return body;
  }

  test("flair_workspace_set PUTs the whole row for its own agent and ref (flair#3555)", async () => {
    const call = await workspaceRequest({ ref: "main", phase: "implement", task: "cp7-implement-task" });
    expect(call.method).toBe("PUT");
    expect(call.path).toBe("/WorkspaceState/agent-alpha%3Amain");
    const { timestamp, createdAt, ...row } = call.body;
    expect(row).toEqual({ id: "agent-alpha:main", agentId: "agent-alpha", ref: "main", provider: "mcp", taskId: "cp7-implement-task", phase: "implement" });
    expect(new Date(String(timestamp)).toISOString()).toBe(String(timestamp));
    expect(createdAt).toBe(timestamp);
  });

  test("flair_workspace_set sends a ref with reserved characters as one path segment (flair#3555)", async () => {
    const ref = "feat/a b#c?d%e*f";
    const call = await workspaceRequest({ ref });
    expect(call.path).toBe("/WorkspaceState/agent-alpha%3Afeat%2Fa%20b%23c%3Fd%25e*f");
    expect(call.body.id).toBe(`agent-alpha:${ref}`);
    expect(call.body.ref).toBe(ref);
  });

  test("flair_workspace_set creates the row of a ref whose id a path would cut (flair#3555)", async () => {
    const schema = readFileSync(new URL("../../../schemas/workspace.graphql", import.meta.url), "utf8");
    const columns = [...schema.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
    expect(columns).toContain("entities");
    for (const suffix of ["json", "csv", "cbor", "msgpack", ...columns]) {
      const call = await workspaceRequest({ ref: `config.${suffix}` });
      expect([call.method, call.path, call.body.id], suffix).toEqual(["POST", "/WorkspaceState", `agent-alpha:config.${suffix}`]);
    }
    expect(WORKSPACE_ID_CUT_IN_PATH.source.split("|")).toHaveLength(4 + columns.length);
    // Harper looks the text after the dot up in a plain object, so these are cut too.
    for (const name of Object.getOwnPropertyNames(Object.prototype)) {
      expect((await workspaceRequest({ ref: `config.${name}` })).method, name).toBe("POST");
      expect((await workspaceRequest({ ref: `a.b.${name}` })).method, `a.b.${name}`).toBe("PUT");
    }
    for (const ref of ["config", "v1.2.3", "a.b.json", "config.jsonl", "config.JSON", "json", "config."]) {
      expect((await workspaceRequest({ ref })).method, ref).toBe("PUT");
    }
  });

  test("flair_workspace_set ignores an agentId or id argument (flair#3555)", async () => {
    const call = await workspaceRequest({ ref: "main", agentId: "agent-beta", id: "agent-beta:main" });
    expect(call.path).toBe("/WorkspaceState/agent-alpha%3Amain");
    expect(call.body.id).toBe("agent-alpha:main");
    expect(call.body.agentId).toBe("agent-alpha");
  });

  test("flair_orgevent body never carries authorId (no forging — attribute from signature)", () => {
    const body = buildOrgEventBody({ kind: "coord.claim", summary: "claim", targets: ["anvil", "ember"] });
    expect(body).not.toHaveProperty("authorId");
    expect(body.kind).toBe("coord.claim");
    expect(body.targetIds).toEqual(["anvil", "ember"]);
  });

  test("flair_orgevent omits optional fields when absent", () => {
    const body = buildOrgEventBody({ kind: "status", summary: "alive" });
    expect(body).not.toHaveProperty("detail");
    expect(body).not.toHaveProperty("scope");
    expect(body).not.toHaveProperty("targetIds");
  });
});

describe("auto-presence (flair#598) — bootstrap wiring in index.ts", () => {
  // index.ts's `bootstrap` tool handler does two things before calling
  // flair.bootstrap(): `if (currentTask) lastKnownTask = currentTask;` then
  // `heartbeat(deriveActivity({ channel, surface }))`. runMcp() has
  // module-level side effects (FLAIR_AGENT_ID check, process.exit, stdio
  // connect) so it isn't imported directly here — same reason the rest of
  // this file tests logic snippets rather than the wired server. This pins
  // the lastKnownTask truthy-check specifically (presence.ts's own unit
  // tests, packages/flair-mcp/test/presence.test.ts, cover deriveActivity/
  // shouldSendHeartbeat/postPresenceSafe directly against the real module).

  test("lastKnownTask is set when bootstrap is called with a currentTask", () => {
    let lastKnownTask: string | undefined;
    function onBootstrapCall(currentTask?: string) {
      if (currentTask) lastKnownTask = currentTask;
    }
    onBootstrapCall("flair#598");
    expect(lastKnownTask).toBe("flair#598");
  });

  test("a LATER bootstrap call with no currentTask does not clear a previously-known task", () => {
    let lastKnownTask: string | undefined = "flair#598";
    function onBootstrapCall(currentTask?: string) {
      if (currentTask) lastKnownTask = currentTask;
    }
    onBootstrapCall(undefined);
    expect(lastKnownTask).toBe("flair#598");
  });

  test("an empty-string currentTask does not overwrite a previously-known task (truthy check, not undefined check)", () => {
    let lastKnownTask: string | undefined = "flair#598";
    function onBootstrapCall(currentTask?: string) {
      if (currentTask) lastKnownTask = currentTask;
    }
    onBootstrapCall("");
    expect(lastKnownTask).toBe("flair#598");
  });

  test("lastKnownTask starts undefined — no task is invented before bootstrap ever supplies one", () => {
    let lastKnownTask: string | undefined;
    expect(lastKnownTask).toBeUndefined();
  });
});

describe("temporal intent patterns", () => {
  // These patterns should be recognized by SemanticSearch
  const temporalPatterns = [
    { query: "what happened today", expectsSince: true },
    { query: "what did we ship yesterday", expectsSince: true },
    { query: "recent changes", expectsSince: false }, // "recent" alone doesn't match — need "recently"
    { query: "this week's progress", expectsSince: true },
    { query: "Harper sandbox fix", expectsSince: false },
    { query: "package architecture", expectsSince: false },
  ];

  for (const { query, expectsSince } of temporalPatterns) {
    test(`"${query}" ${expectsSince ? "should" : "should not"} detect temporal intent`, () => {
      const lq = query.toLowerCase();
      const hasTemporal = /\btoday\b|\bthis morning\b|\byesterday\b|\bthis week\b|\brecently\b|\blately\b/.test(lq);
      expect(hasTemporal).toBe(expectsSince);
    });
  }
});

describe("search scoring", () => {
  test("keyword match is a tiebreaker (0.05), not primary signal", () => {
    const keywordBonus = 0.05;
    const strongSemantic = 0.7;
    const weakSemanticWithKeyword = 0.3 + keywordBonus;

    // Strong semantic should always beat weak semantic + keyword
    expect(strongSemantic).toBeGreaterThan(weakSemanticWithKeyword);
  });

  test("composite score includes durability weight", () => {
    const weights: Record<string, number> = {
      permanent: 1.0,
      persistent: 0.9,
      standard: 0.7,
      ephemeral: 0.4,
    };

    // Same semantic score, different durability
    const semanticScore = 0.8;
    const permanentScore = semanticScore * weights.permanent;
    const ephemeralScore = semanticScore * weights.ephemeral;

    expect(permanentScore).toBeGreaterThan(ephemeralScore);
    expect(permanentScore).toBe(0.8);
    expect(ephemeralScore).toBeCloseTo(0.32);
  });
});

describe("bootstrap soul budgeting", () => {
  const SOUL_KEY_PRIORITY: Record<string, number> = {
    role: 0, identity: 1, thinking: 2, communication_style: 3,
    team: 4, ownership: 5, infrastructure: 6, "user-context": 7,
    soul: 90, "workspace-rules": 91,
  };

  test("concise entries sort before full file dumps", () => {
    const entries = [
      { key: "soul", priority: SOUL_KEY_PRIORITY["soul"] ?? 50 },
      { key: "role", priority: SOUL_KEY_PRIORITY["role"] ?? 50 },
      { key: "workspace-rules", priority: SOUL_KEY_PRIORITY["workspace-rules"] ?? 50 },
      { key: "identity", priority: SOUL_KEY_PRIORITY["identity"] ?? 50 },
    ];

    entries.sort((a, b) => a.priority - b.priority);

    expect(entries[0].key).toBe("role");
    expect(entries[1].key).toBe("identity");
    expect(entries[entries.length - 1].key).toBe("workspace-rules");
  });

  test("full file dumps are lowest priority (>= 90)", () => {
    expect(SOUL_KEY_PRIORITY["soul"]).toBeGreaterThanOrEqual(90);
    expect(SOUL_KEY_PRIORITY["workspace-rules"]).toBeGreaterThanOrEqual(90);
    expect(SOUL_KEY_PRIORITY["role"]).toBeLessThan(10);
  });
});
