import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";

// Mock fetch globally
const originalFetch = globalThis.fetch;
let mockFetch: ReturnType<typeof mock>;
const CLIENT_ENV = ["FLAIR_URL", "FLAIR_AGENT_ID", "FLAIR_CLIENT", "FLAIR_ADMIN_USER", "FLAIR_ADMIN_PASSWORD"];
const savedClientEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of CLIENT_ENV) {
    savedClientEnv[key] = process.env[key];
    delete process.env[key];
  }
  mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
  globalThis.fetch = mockFetch as any;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of CLIENT_ENV) {
    if (savedClientEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedClientEnv[key];
  }
});

// Import after mock setup
const { FlairClient, FlairError, canonicalRelationshipId } = await import("../src/client.js");
const authMod = await import("../src/auth.js");
import { generateKeyPairSync } from "node:crypto";

describe("FlairClient", () => {
  test("constructor uses default URL when none provided", () => {
    const client = new FlairClient({ agentId: "test" });
    expect(client.url).toBe("http://localhost:19926");
  });

  test("constructor uses provided URL", () => {
    const client = new FlairClient({ agentId: "test", url: "http://custom:1234" });
    expect(client.url).toBe("http://custom:1234");
  });

  test("constructor strips trailing slash from URL", () => {
    const client = new FlairClient({ agentId: "test", url: "http://example.com/" });
    expect(client.url).toBe("http://example.com");
  });

  test("constructor uses FLAIR_URL env var", () => {
    process.env.FLAIR_URL = "http://envvar:5555";
    const client = new FlairClient({ agentId: "test" });
    expect(client.url).toBe("http://envvar:5555");
    delete process.env.FLAIR_URL;
  });

  test("agentId is set from config", () => {
    const client = new FlairClient({ agentId: "mybot" });
    expect(client.agentId).toBe("mybot");
  });

  test("an omitted agentId uses FLAIR_AGENT_ID", async () => {
    process.env.FLAIR_AGENT_ID = "ambient-agent";
    const { privateKey } = generateKeyPairSync("ed25519");
    for (const config of [{}, { agentId: undefined }]) {
      const client = new FlairClient({ ...config, privateKey });
      expect(client.agentId).toBe("ambient-agent");
      await client.request("GET", "/Memory");
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const [, init] of (mockFetch as any).mock.calls) {
      expect(init.headers.Authorization).toStartWith("TPS-Ed25519 ambient-agent:");
    }
  });

  test("an explicit empty agentId does not use FLAIR_AGENT_ID", () => {
    process.env.FLAIR_AGENT_ID = "ambient-agent";
    for (const agentId of ["", " \t ", "explicit-agent"]) {
      const client = new FlairClient({ agentId });
      expect(client.agentId).toBe(agentId);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ─── flair#718 authorship-provenance ───────────────────────────────────────
  describe("claimedClient (flair#718 authorship-provenance)", () => {
    test("absent by default — neither config nor FLAIR_CLIENT set", () => {
      const client = new FlairClient({ agentId: "test" });
      expect(client.claimedClient).toBeUndefined();
    });

    test("set from the explicit config field", () => {
      const client = new FlairClient({ agentId: "test", claimedClient: "claude-code" });
      expect(client.claimedClient).toBe("claude-code");
    });

    test("set from the FLAIR_CLIENT env var when config omits it", () => {
      process.env.FLAIR_CLIENT = "codex";
      const client = new FlairClient({ agentId: "test" });
      expect(client.claimedClient).toBe("codex");
      delete process.env.FLAIR_CLIENT;
    });

    test("explicit config field wins over FLAIR_CLIENT env", () => {
      process.env.FLAIR_CLIENT = "codex";
      const client = new FlairClient({ agentId: "test", claimedClient: "gemini" });
      expect(client.claimedClient).toBe("gemini");
      delete process.env.FLAIR_CLIENT;
    });
  });

  // ─── flair#1254 — unsubstituted ${...} literals in the client's OWN env
  // fallbacks read as unset, so the existing defaults apply. Mirrors
  // flair-mcp's #1253 boundary strip, one layer down where every consumer
  // (CLI, adk, langgraph, n8n, ...) is covered at once.
  describe("interpolation-literal env fallbacks (flair#1254)", () => {
    const SAVED: Record<string, string | undefined> = {};
    const VARS = ["FLAIR_URL", "FLAIR_AGENT_ID", "FLAIR_CLIENT", "FLAIR_ADMIN_USER", "FLAIR_ADMIN_PASSWORD"];
    beforeEach(() => {
      for (const v of VARS) { SAVED[v] = process.env[v]; delete process.env[v]; }
    });
    afterEach(() => {
      for (const v of VARS) {
        if (SAVED[v] === undefined) delete process.env[v];
        else process.env[v] = SAVED[v]!;
      }
    });

    test("positive control (#1253 mirror): url undefined + literal ${FLAIR_URL} in env resolves to DEFAULT_URL, not the literal", () => {
      process.env.FLAIR_URL = "${FLAIR_URL}";
      const client = new FlairClient({ url: undefined, agentId: "test" });
      expect(client.url).toBe("http://localhost:19926");
      expect(client.url).not.toContain("${");
    });

    test("a real FLAIR_URL env value still wins over the default (guard is literal-shaped only)", () => {
      process.env.FLAIR_URL = "http://real-host:5555";
      const client = new FlairClient({ agentId: "test" });
      expect(client.url).toBe("http://real-host:5555");
    });

    test("an explicit config.url beats even a literal-free env (no behavior change)", () => {
      process.env.FLAIR_URL = "${FLAIR_URL}";
      const client = new FlairClient({ agentId: "test", url: "http://explicit:1234" });
      expect(client.url).toBe("http://explicit:1234");
    });

    test("literal ${FLAIR_AGENT_ID} reads as unset — agentId falls back to empty, not the literal", () => {
      process.env.FLAIR_AGENT_ID = "${FLAIR_AGENT_ID}";
      const client = new FlairClient({});
      expect(client.agentId).toBe("");
    });

    test("literal ${FLAIR_CLIENT} reads as unset — claimedClient stays undefined", () => {
      process.env.FLAIR_CLIENT = "${FLAIR_CLIENT}";
      const client = new FlairClient({ agentId: "test" });
      expect(client.claimedClient).toBeUndefined();
    });

    test("literal ${FLAIR_ADMIN_USER}/${FLAIR_ADMIN_PASSWORD} read as unset — no basic-auth header is manufactured from placeholders", () => {
      process.env.FLAIR_ADMIN_USER = "${FLAIR_ADMIN_USER}";
      process.env.FLAIR_ADMIN_PASSWORD = "${FLAIR_ADMIN_PASSWORD}";
      const client = new FlairClient({ agentId: "test" });
      expect((client as any).basicAuth).toBeNull();
    });

    test("real admin env values still produce basic auth (guard does not over-fire)", () => {
      process.env.FLAIR_ADMIN_USER = "admin";
      process.env.FLAIR_ADMIN_PASSWORD = "s3cret";
      const client = new FlairClient({ agentId: "test" });
      expect((client as any).basicAuth).toStartWith("Basic ");
    });

    test("literal ${FLAIR_KEY_DIR} reads as unset — key resolution never probes a directory literally named ${FLAIR_KEY_DIR}", () => {
      const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
      const { join } = require("node:path") as typeof import("node:path");
      const { tmpdir } = require("node:os") as typeof import("node:os");
      const savedKeyDir = process.env.FLAIR_KEY_DIR;
      const savedCwd = process.cwd();
      const root = mkdtempSync(join(tmpdir(), "flair-client-keydir-1254-"));
      try {
        // A directory LITERALLY named "${FLAIR_KEY_DIR}" relative to cwd — the
        // path the unguarded fallback would resolve and find.
        const literalDir = join(root, "${FLAIR_KEY_DIR}");
        mkdirSync(literalDir, { recursive: true });
        writeFileSync(join(literalDir, "keydir-1254-agent.key"), "not-a-real-key\n");
        process.chdir(root);
        process.env.FLAIR_KEY_DIR = "${FLAIR_KEY_DIR}";
        const found = authMod.resolveKeyPath("keydir-1254-agent");
        // Guarded: the literal reads as unset, the standard locations don't
        // have this agent, so resolution finds nothing — instead of returning
        // the planted file under the literal-named directory.
        expect(found).toBeNull();
      } finally {
        process.chdir(savedCwd);
        if (savedKeyDir === undefined) delete process.env.FLAIR_KEY_DIR;
        else process.env.FLAIR_KEY_DIR = savedKeyDir;
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("MemoryApi", () => {
  test("write returns constructed record with ID", async () => {
    // Harper PUT returns {}
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.write("hello world");

    expect(result.id).toMatch(/^test-/);
    expect(result.content).toBe("hello world");
    expect(result.agentId).toBe("test");
    expect(result.type).toBe("session");
    expect(result.durability).toBe("standard");
  });

  test("every request declares X-Flair-Client: flair-client/<this package version> (flair#1383)", async () => {
    const { flairClientVersion, flairClientVersionToken, FLAIR_CLIENT_VERSION_HEADER } = await import("../src/version.js");
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("hello world");

    const call = (mockFetch as any).mock.calls[0];
    expect(call[1].headers[FLAIR_CLIENT_VERSION_HEADER]).toBe(flairClientVersionToken());
    expect(call[1].headers[FLAIR_CLIENT_VERSION_HEADER]).toMatch(/^flair-client\/\d+\.\d+\.\d+/);
    expect(flairClientVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("write with custom options", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.write("important decision", {
      type: "decision",
      durability: "persistent",
      tags: ["project-x"],
    });

    expect(result.type).toBe("decision");
    expect(result.durability).toBe("persistent");
    expect(result.tags).toEqual(["project-x"]);
  });

  test("write with custom ID", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.write("hello", { id: "custom-id-123" });

    expect(result.id).toBe("custom-id-123");
  });

  test("search maps _score from response", async () => {
    const searchResponse = {
      results: [
        { id: "mem-1", content: "first result", _score: 0.85, type: "fact", createdAt: "2026-03-21" },
        { id: "mem-2", content: "second result", _score: 0.72, type: "lesson" },
      ],
    };
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(searchResponse), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const results = await client.memory.search("test query");

    expect(results).toHaveLength(2);
    expect(results[0].score).toBe(0.85);
    expect(results[0].id).toBe("mem-1");
    expect(results[0].content).toBe("first result");
    expect(results[1].score).toBe(0.72);
  });

  test("search with minScore filters results", async () => {
    const searchResponse = {
      results: [
        { id: "mem-1", content: "high", _score: 0.85 },
        { id: "mem-2", content: "low", _score: 0.3 },
      ],
    };
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(searchResponse), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const results = await client.memory.search("test", { minScore: 0.5 });

    expect(results).toHaveLength(1);
    expect(results[0].id).toBe("mem-1");
  });

  test("search returns empty array when no results", async () => {
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const results = await client.memory.search("nothing");

    expect(results).toHaveLength(0);
  });

  test("get returns null on 404", async () => {
    mockFetch = mock(() => Promise.resolve(new Response('{"error":"not found"}', { status: 404 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.get("nonexistent");

    expect(result).toBeNull();
  });

  test("delete calls DELETE method", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.delete("mem-1");

    expect(mockFetch).toHaveBeenCalled();
    const call = (mockFetch as any).mock.calls[0];
    expect(call[0]).toContain("/Memory/mem-1");
    expect(call[1].method).toBe("DELETE");
  });

  test("write() with dedup:true makes exactly one call — the gate is server-side now", async () => {
    // No client-side pre-flight search exists anymore (memory-integrity fix,
    // flair#526) — dedup/dedupThreshold are forwarded as hints in the SAME
    // PUT body, never a separate search-then-write round trip.
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.write("short", { dedup: true });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.content).toBe("short");
    const call = (mockFetch as any).mock.calls[0];
    expect(call[1].method).toBe("PUT");
    const body = JSON.parse(call[1].body);
    expect(body.dedup).toBe(true);
  });

  test("write() surfaces a server-reported dedup collision signal, never suppresses", async () => {
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      deduplicated: true,
      matchedId: "test-existing-1",
      matchConfidence: { cosine: 0.96, lexical: 0.7 },
      written: true,
    }), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.write("new distinct content that is long enough", { dedup: true });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.content).toBe("new distinct content that is long enough");
    expect(result.id).not.toBe("test-existing-1");
    expect((result as any).deduplicated).toBe(true);
    expect((result as any).matchedId).toBe("test-existing-1");
    expect((result as any).written).toBe(true);
  });

  test("write() forwards visibility ONLY when the caller sets it — opt-in, no forced default (Layer 1)", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("content long enough to matter", { visibility: "private" });

    const call = (mockFetch as any).mock.calls[0];
    const body = JSON.parse(call[1].body);
    expect(body.visibility).toBe("private");
  });

  test("write() omits visibility entirely when the caller doesn't set it — no client-side default duplicated", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("content long enough to matter");

    const call = (mockFetch as any).mock.calls[0];
    const body = JSON.parse(call[1].body);
    expect("visibility" in body).toBe(false);
  });

  test("write() forwards visibility:'shared' too (not just a falsy-check bug)", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("content long enough to matter", { visibility: "shared" });

    const call = (mockFetch as any).mock.calls[0];
    const body = JSON.parse(call[1].body);
    expect(body.visibility).toBe("shared");
  });

  test("write() forwards usedMemoryIds ONLY when the caller supplies a non-empty list (flair#1147)", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("content long enough to matter", { usedMemoryIds: ["mem-cited"] });

    const body = JSON.parse((mockFetch as any).mock.calls[0][1].body);
    expect(body.usedMemoryIds).toEqual(["mem-cited"]);
  });

  test("write() omits usedMemoryIds entirely when the caller doesn't set it — no client-side default", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.write("content long enough to matter");

    const body = JSON.parse((mockFetch as any).mock.calls[0][1].body);
    expect("usedMemoryIds" in body).toBe(false);
  });

  test("update() default mode, to a server that names no capability: reads existing, PUTs merged content to the SAME id, clears stale embedding", async () => {
    const existing = {
      id: "mem-1", agentId: "test", content: "old content", type: "session",
      durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z",
      embedding: [0.1, 0.2, 0.3], embeddingModel: "test-model",
    };
    mockFetch = mock((_url: string, init?: any) => {
      if (init?.method === "GET") {
        return Promise.resolve(new Response(JSON.stringify(existing), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ written: true, deduplicated: false }), { status: 200 }));
    });
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.update("mem-1", "new content");

    // The read of the row, the question to /Health, and the write.
    expect(mockFetch).toHaveBeenCalledTimes(3);
    const putCall = (mockFetch as any).mock.calls.find((c: any) => c[1].method === "PUT");
    expect(putCall[0]).toContain("/Memory/mem-1");
    const putBody = JSON.parse(putCall[1].body);
    expect(putBody.id).toBe("mem-1");
    expect(putBody.content).toBe("new content");
    expect(putBody.embedding).toBeUndefined();
    expect(result.id).toBe("mem-1");
    expect(result.content).toBe("new content");
  });

  test("update() preserveHistory: writes a NEW id with supersedes = old id", async () => {
    const existing = {
      id: "mem-1", agentId: "test", content: "old content", type: "session",
      durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z",
      embedding: [0.1, 0.2, 0.3], embeddingModel: "test-model", validFrom: "2026-01-01T00:00:00Z",
    };
    mockFetch = mock((_url: string, init?: any) => {
      if (init?.method === "GET") {
        return Promise.resolve(new Response(JSON.stringify(existing), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ written: true, deduplicated: false }), { status: 200 }));
    });
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.update("mem-1", "new version", { preserveHistory: true });

    const putCall = (mockFetch as any).mock.calls.find((c: any) => c[1].method === "PUT");
    const putBody = JSON.parse(putCall[1].body);
    expect(putBody.id).not.toBe("mem-1");
    expect(putBody.supersedes).toBe("mem-1");
    expect(putBody.content).toBe("new version");
    expect(putBody.embedding).toBeUndefined();
    expect(putBody.validFrom).toBeUndefined();
    expect(result.id).not.toBe("mem-1");
    expect(result.content).toBe("new version");
  });

  test("update() on a nonexistent id throws rather than writing", async () => {
    mockFetch = mock(() => Promise.resolve(new Response('{"error":"not found"}', { status: 404 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await expect(client.memory.update("nonexistent", "x")).rejects.toThrow();
    // Only the GET happened — no PUT was attempted.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("update() forwards usedMemoryIds on the in-place PUT (flair#1147)", async () => {
    const existing = {
      id: "mem-1", agentId: "test", content: "old content", type: "session",
      durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z",
    };
    mockFetch = mock((_url: string, init?: any) => {
      if (init?.method === "GET") {
        return Promise.resolve(new Response(JSON.stringify(existing), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ written: true }), { status: 200 }));
    });
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.memory.update("mem-1", "new content", { usedMemoryIds: ["mem-cited"] });

    const putCall = (mockFetch as any).mock.calls.find((c: any) => c[1].method === "PUT");
    const putBody = JSON.parse(putCall[1].body);
    expect(putBody.usedMemoryIds).toEqual(["mem-cited"]);
  });

  // ─── flair#718 authorship-provenance — claimedClient forwarding on memory writes ──
  describe("claimedClient forwarding (flair#718 authorship-provenance)", () => {
    test("write(): claimedClient is included in the PUT body when the client has one configured", async () => {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;

      const client = new FlairClient({ agentId: "test", claimedClient: "claude-code" });
      await client.memory.write("hello world");

      const call = (mockFetch as any).mock.calls[0];
      const body = JSON.parse(call[1].body);
      expect(body.claimedClient).toBe("claude-code");
    });

    test("write(): claimedClient is OMITTED from the body entirely when the client has none configured", async () => {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;

      const client = new FlairClient({ agentId: "test" });
      await client.memory.write("hello world");

      const call = (mockFetch as any).mock.calls[0];
      const body = JSON.parse(call[1].body);
      expect("claimedClient" in body).toBe(false);
    });

    test("write(): FLAIR_CLIENT env var (no explicit config field) also forwards", async () => {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;
      process.env.FLAIR_CLIENT = "cursor";

      const client = new FlairClient({ agentId: "test" });
      await client.memory.write("hello world");
      delete process.env.FLAIR_CLIENT;

      const call = (mockFetch as any).mock.calls[0];
      const body = JSON.parse(call[1].body);
      expect(body.claimedClient).toBe("cursor");
    });

    test("update() (default mode): claimedClient is included in the merged PUT body", async () => {
      const existing = {
        id: "mem-1", agentId: "test", content: "old content", type: "session",
        durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z",
      };
      mockFetch = mock((_url: string, init?: any) => {
        if (init?.method === "GET") return Promise.resolve(new Response(JSON.stringify(existing), { status: 200 }));
        return Promise.resolve(new Response(JSON.stringify({ written: true }), { status: 200 }));
      });
      globalThis.fetch = mockFetch as any;

      const client = new FlairClient({ agentId: "test", claimedClient: "gemini" });
      await client.memory.update("mem-1", "new content");

      const putCall = (mockFetch as any).mock.calls.find((c: any) => c[1].method === "PUT");
      const putBody = JSON.parse(putCall[1].body);
      expect(putBody.claimedClient).toBe("gemini");
    });

    test("update() (preserveHistory mode): claimedClient is included on the new-version write", async () => {
      const existing = {
        id: "mem-1", agentId: "test", content: "old content", type: "session",
        durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z",
      };
      mockFetch = mock((_url: string, init?: any) => {
        if (init?.method === "GET") return Promise.resolve(new Response(JSON.stringify(existing), { status: 200 }));
        return Promise.resolve(new Response(JSON.stringify({ written: true }), { status: 200 }));
      });
      globalThis.fetch = mockFetch as any;

      const client = new FlairClient({ agentId: "test", claimedClient: "codex" });
      await client.memory.update("mem-1", "new version", { preserveHistory: true });

      const putCall = (mockFetch as any).mock.calls.find((c: any) => c[1].method === "PUT");
      const putBody = JSON.parse(putCall[1].body);
      expect(putBody.claimedClient).toBe("codex");
    });
  });

  /** Build a Memory row for list() tests; override any field. */
  const memoryRow = (over: Record<string, unknown> = {}) => ({
    id: "m",
    agentId: "test",
    content: "content",
    type: "session",
    durability: "standard",
    tags: [],
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  });

  test("list GETs the supported Memory collection read with agentId scope", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("[]", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "testAgentId" });
    await client.memory.list();

    expect(mockFetch).toHaveBeenCalled();
    const call = (mockFetch as any).mock.calls[0];
    // Harper's dispatcher maps every POST to resource.post() and has no
    // URL-suffix routing, so /Memory/search_by_conditions answered 405.
    // Collection reads use the supported collection GET — the same shape
    // SoulApi.list() uses.
    expect(call[0]).toBe("http://localhost:19926/Memory?agentId=testAgentId");
    expect(call[1].method).toBe("GET");
    expect(call[1].body).toBeUndefined();
  });

  test("list returns only memories owned by the calling agent", async () => {
    const rows = [
      memoryRow({ id: "mine", agentId: "test" }),
      memoryRow({ id: "theirs", agentId: "someone-else" }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list();

    expect(result.map((m) => m.id)).toEqual(["mine"]);
  });

  test("list with subject filters the returned rows", async () => {
    const rows = [
      memoryRow({ id: "match", subject: "project-x" }),
      memoryRow({ id: "other", subject: "project-y" }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ subject: "project-x" });

    expect(result.map((m) => m.id)).toEqual(["match"]);
  });

  test("list with tags keeps only rows carrying every tag", async () => {
    const rows = [
      memoryRow({ id: "both", tags: ["foo", "bar"] }),
      memoryRow({ id: "one", tags: ["foo"] }),
      memoryRow({ id: "none", tags: [] }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ tags: ["foo", "bar"] });

    expect(result.map((m) => m.id)).toEqual(["both"]);
  });

  test("list with type filters the returned rows", async () => {
    const rows = [
      memoryRow({ id: "lesson", type: "lesson" }),
      memoryRow({ id: "session", type: "session" }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ type: "lesson" });

    expect(result.map((m) => m.id)).toEqual(["lesson"]);
  });

  test("list with durability filters the returned rows", async () => {
    const rows = [
      memoryRow({ id: "ephemeral", durability: "ephemeral" }),
      memoryRow({ id: "standard", durability: "standard" }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ durability: "ephemeral" });

    expect(result.map((m) => m.id)).toEqual(["ephemeral"]);
  });

  test("list applies limit after filtering", async () => {
    const rows = [
      memoryRow({ id: "a", type: "lesson" }),
      memoryRow({ id: "b", type: "session" }),
      memoryRow({ id: "c", type: "lesson" }),
      memoryRow({ id: "d", type: "lesson" }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ type: "lesson", limit: 2 });

    expect(result.map((m) => m.id)).toEqual(["a", "c"]);
  });

  test("list with order sorts client-side (asc)", async () => {
    const memories = [
      { id: "a", agentId: "test", content: "first", type: "session", durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z" },
      { id: "b", agentId: "test", content: "second", type: "session", durability: "standard", tags: [], createdAt: "2026-03-01T00:00:00Z" },
      { id: "c", agentId: "test", content: "third", type: "session", durability: "standard", tags: [], createdAt: "2026-02-01T00:00:00Z" },
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(memories), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ order: "createdAt-asc" });

    expect(result[0].id).toBe("a");
    expect(result[1].id).toBe("c");
    expect(result[2].id).toBe("b");
  });

  test("list with order sorts client-side (desc)", async () => {
    const memories = [
      { id: "a", agentId: "test", content: "first", type: "session", durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z" },
      { id: "b", agentId: "test", content: "second", type: "session", durability: "standard", tags: [], createdAt: "2026-03-01T00:00:00Z" },
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(memories), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ order: "createdAt-desc" });

    expect(result[0].id).toBe("b");
    expect(result[1].id).toBe("a");
  });

  test("list handles { results: [...] } response shape", async () => {
    const results = {
      results: [
        { id: "m1", agentId: "test", content: "x", type: "session", durability: "standard", tags: [], createdAt: "2026-01-01T00:00:00Z" },
      ],
    };
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(results), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list();

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("m1");
  });

  test("list combines all filters with AND", async () => {
    const rows = [
      memoryRow({ id: "hit", subject: "chat:abc", type: "lesson", durability: "persistent", tags: ["important", "urgent"] }),
      memoryRow({ id: "wrong-subject", subject: "chat:xyz", type: "lesson", durability: "persistent", tags: ["important", "urgent"] }),
      memoryRow({ id: "missing-tag", subject: "chat:abc", type: "lesson", durability: "persistent", tags: ["important"] }),
      memoryRow({ id: "wrong-durability", subject: "chat:abc", type: "lesson", durability: "standard", tags: ["important", "urgent"] }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({
      type: "lesson",
      durability: "persistent",
      subject: "chat:abc",
      tags: ["important", "urgent"],
    });

    expect(result.map((m) => m.id)).toEqual(["hit"]);
  });

  test("list with an empty tags array filters nothing", async () => {
    const rows = [
      memoryRow({ id: "a", tags: [] }),
      memoryRow({ id: "b", tags: ["x"] }),
    ];
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(rows), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.memory.list({ tags: [] });

    expect(result.map((m) => m.id)).toEqual(["a", "b"]);
  });

});

describe("RelationshipApi", () => {
  test("write PUTs to /Relationship/<canonical-id> with the triple fields", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    const result = await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const call = (mockFetch as any).mock.calls[0];
    expect(call[1].method).toBe("PUT");
    expect(call[0]).toMatch(/\/Relationship\/[A-Za-z0-9_-]{22}$/);
    const body = JSON.parse(call[1].body);
    expect(body.subject).toBe("nathan");
    expect(body.predicate).toBe("manages");
    expect(body.object).toBe("flair");
    // agentId is never sent in the body — the server derives it from the
    // signed request, never trusts a client-supplied value.
    expect("agentId" in body).toBe(false);
    expect(result.agentId).toBe("flint");
  });

  test("write() never sends an explicit id in the body — the URL id IS the canonical id", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });

    const call = (mockFetch as any).mock.calls[0];
    const urlId = call[0].split("/Relationship/")[1];
    const body = JSON.parse(call[1].body);
    expect(body.id).toBe(urlId);
  });

  test("re-asserting the SAME triple writes to the SAME canonical id (upsert, not a new row)", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair", confidence: 1.0 });
    await client.relationship.write({ subject: "Nathan", predicate: "MANAGES", object: "Flair", confidence: 0.6 });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const path1 = (mockFetch as any).mock.calls[0][0];
    const path2 = (mockFetch as any).mock.calls[1][0];
    // Same id despite differing confidence AND differing case — the id hash
    // is computed over the lowercased triple, and confidence is deliberately
    // excluded from the hash (a mutable field, not part of the identity).
    expect(path2).toBe(path1);
  });

  test("a different triple (different predicate) produces a DIFFERENT canonical id", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });
    await client.relationship.write({ subject: "nathan", predicate: "advises", object: "flair" });

    const path1 = (mockFetch as any).mock.calls[0][0];
    const path2 = (mockFetch as any).mock.calls[1][0];
    expect(path2).not.toBe(path1);
  });

  test("the SAME triple asserted by a DIFFERENT agent produces a DIFFERENT canonical id (per-owner, no cross-agent collision)", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const clientA = new FlairClient({ agentId: "flint" });
    const clientB = new FlairClient({ agentId: "anvil" });
    await clientA.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });
    await clientB.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });

    const path1 = (mockFetch as any).mock.calls[0][0];
    const path2 = (mockFetch as any).mock.calls[1][0];
    expect(path2).not.toBe(path1);
  });

  test("write forwards confidence/validFrom/validTo/source only when set", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });

    const body = JSON.parse((mockFetch as any).mock.calls[0][1].body);
    expect("confidence" in body).toBe(false);
    expect("validFrom" in body).toBe(false);
    expect("validTo" in body).toBe(false);
    expect("source" in body).toBe(false);

    mockFetch.mockClear();
    await client.relationship.write({
      subject: "nathan", predicate: "manages", object: "flair",
      confidence: 0.8, validFrom: "2026-01-01T00:00:00Z", validTo: "2026-06-01T00:00:00Z", source: "mem-123",
    });
    const body2 = JSON.parse((mockFetch as any).mock.calls[0][1].body);
    expect(body2.confidence).toBe(0.8);
    expect(body2.validFrom).toBe("2026-01-01T00:00:00Z");
    expect(body2.validTo).toBe("2026-06-01T00:00:00Z");
    expect(body2.source).toBe("mem-123");
  });

  test("get returns null on 404", async () => {
    mockFetch = mock(() => Promise.resolve(new Response('{"error":"not found"}', { status: 404 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    const result = await client.relationship.get("nonexistent");

    expect(result).toBeNull();
  });

  test("delete calls DELETE method", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "flint" });
    await client.relationship.delete("rel-1");

    const call = (mockFetch as any).mock.calls[0];
    expect(call[0]).toContain("/Relationship/rel-1");
    expect(call[1].method).toBe("DELETE");
  });
});

describe("canonicalRelationshipId", () => {
  test("is deterministic for the same inputs", async () => {
    const { canonicalRelationshipId } = await import("../src/client.js");
    const a = canonicalRelationshipId("flint", "nathan", "manages", "flair");
    const b = canonicalRelationshipId("flint", "nathan", "manages", "flair");
    expect(a).toBe(b);
  });

  test("is case-insensitive (matches the lowercasing the resource itself applies)", async () => {
    const { canonicalRelationshipId } = await import("../src/client.js");
    const a = canonicalRelationshipId("flint", "nathan", "manages", "flair");
    const b = canonicalRelationshipId("FLINT", "Nathan", "MANAGES", "Flair");
    expect(a).toBe(b);
  });

  test("field-boundary shift produces a different id (delimiter guards against concatenation ambiguity)", async () => {
    const { canonicalRelationshipId } = await import("../src/client.js");
    // "a"+"bc" must not collide with "ab"+"c" when subject/predicate shift a
    // character across the boundary — naive concatenation without a
    // separator would make these ambiguous.
    const a = canonicalRelationshipId("agent", "a", "bcmanages", "x");
    const b = canonicalRelationshipId("agent", "ab", "cmanages", "x");
    expect(a).not.toBe(b);
  });

  test("is a real SHA-256-derived id: 22 base64url chars (16-byte truncation)", async () => {
    const { canonicalRelationshipId } = await import("../src/client.js");
    const id = canonicalRelationshipId("flint", "nathan", "manages", "flair");
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe("SoulApi", () => {
  test("set sends correct request", async () => {
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    await client.soul.set("role", "Security reviewer");

    expect(mockFetch).toHaveBeenCalled();
    const call = (mockFetch as any).mock.calls[0];
    expect(call[0]).toContain("/Soul/");
    expect(call[1].method).toBe("PUT");
  });

  test("get returns null on 404", async () => {
    mockFetch = mock(() => Promise.resolve(new Response('{"error":"not found"}', { status: 404 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.soul.get("nonexistent");

    expect(result).toBeNull();
  });
});

describe("FlairError", () => {
  test("includes method, path, status in message", () => {
    const err = new FlairError("GET", "/test", 500, "internal error");
    expect(err.message).toContain("GET");
    expect(err.message).toContain("/test");
    expect(err.message).toContain("500");
    expect(err.status).toBe(500);
  });
});

describe("bootstrap", () => {
  test("calls BootstrapMemories endpoint", async () => {
    const bootstrapResponse = { context: "## Identity\nrole: test", memoryCount: 5, soulCount: 2, tokenEstimate: 500 };
    mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify(bootstrapResponse), { status: 200 })));
    globalThis.fetch = mockFetch as any;

    const client = new FlairClient({ agentId: "test" });
    const result = await client.bootstrap({ maxTokens: 2000 });

    expect(result.context).toContain("Identity");
    const call = (mockFetch as any).mock.calls[0];
    expect(call[0]).toContain("/BootstrapMemories");
  });
});

describe("privateKey config option", () => {
  let inspectKeyLookupSpy: ReturnType<typeof spyOn>;
  let loadPrivateKeyBoundedSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    // Prevent any actual file reads when privateKey is supplied
    inspectKeyLookupSpy = spyOn(authMod, "inspectKeyLookup").mockImplementation(() => ({
      agentId: "test", home: "/tmp", candidates: [], resolvedPath: null,
    }));
    loadPrivateKeyBoundedSpy = spyOn(authMod, "loadPrivateKeyBounded").mockImplementation(() => {
      throw new Error("loadPrivateKeyBounded should not be called when privateKey is set");
    });
  });

  afterEach(() => {
    inspectKeyLookupSpy.mockRestore();
    loadPrivateKeyBoundedSpy.mockRestore();
  });

  test("privateKey as PEM string resolves to KeyObject without reading files", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });

    const client = new FlairClient({ agentId: "test", privateKey: pem as any });

    // Trigger lazy resolution via health() call
    await client.health();
    // fetch was called — signing succeeded with the PEM key
    expect(mockFetch).toHaveBeenCalled();
    // In-memory keys bypass both the file lookup and bounded read.
    expect(inspectKeyLookupSpy).toHaveBeenCalledTimes(0);
    expect(loadPrivateKeyBoundedSpy).toHaveBeenCalledTimes(0);
  });

  test("privateKey as KeyObject is used directly without reading files", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");

    const client = new FlairClient({ agentId: "test", privateKey: privateKey });

    await client.health();
    expect(mockFetch).toHaveBeenCalled();
    expect(inspectKeyLookupSpy).toHaveBeenCalledTimes(0);
    expect(loadPrivateKeyBoundedSpy).toHaveBeenCalledTimes(0);
  });

  test("privateKey wins when both privateKey and keyPath are supplied", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });

    const client = new FlairClient({
      agentId: "test",
      privateKey: pem as any,
      keyPath: "/nonexistent/path/to/key.key",
    });

    await client.health();
    expect(mockFetch).toHaveBeenCalled();
    // File lookup should never run — privateKey short-circuits.
    expect(inspectKeyLookupSpy).toHaveBeenCalledTimes(0);
    expect(loadPrivateKeyBoundedSpy).toHaveBeenCalledTimes(0);
  });

  test("without privateKey, falls back to keyPath resolution (existing behavior)", async () => {
    const client = new FlairClient({ agentId: "test" });
    await client.health();

    // inspectKeyLookup SHOULD be called (no privateKey → file fallback)
    expect(inspectKeyLookupSpy).toHaveBeenCalledTimes(1);
    expect(inspectKeyLookupSpy).toHaveBeenCalledWith("test", undefined);
  });
});

describe("Memory and Relationship ids in request paths are percent-encoded", () => {
  // Every id must reach the server as exactly one path segment that decodes
  // back to the id, whatever characters it contains.
  const ids = ["a#b", "x?y=1", "a/b/c", "50%", "lg:agent:ns:key", "sp ace"];

  function onlyPathSegment(call: unknown[], resource = "Memory"): string {
    const url = new URL(String(call[0]));
    const parts = url.pathname.split("/").filter(Boolean);
    expect(parts.length).toBe(2); // assertion: /<resource>/<one segment>
    expect(parts[0]).toBe(resource);
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
    return decodeURIComponent(parts[1]);
  }

  test("write, get and delete address exactly the given id", async () => {
    for (const id of ids) {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;
      const client = new FlairClient({ agentId: "test" });
      await client.memory.write("hello", { id });
      await client.memory.get(id);
      await client.memory.delete(id);
      for (const call of mockFetch.mock.calls) expect(onlyPathSegment(call)).toBe(id);
      expect(mockFetch.mock.calls.length).toBe(3);
    }
  });

  test("update reads and writes exactly the given id", async () => {
    for (const id of ids) {
      mockFetch = mock(() => Promise.resolve(new Response(JSON.stringify({ id, agentId: "test", content: "old" }), { status: 200 })));
      globalThis.fetch = mockFetch as any;
      const client = new FlairClient({ agentId: "test" });
      await client.memory.update(id, "new");
      const calls = mockFetch.mock.calls.filter((call: any) => !String(call[0]).endsWith("/Health"));
      expect(calls.length).toBe(2);
      for (const call of calls) expect(onlyPathSegment(call)).toBe(id);
    }
  });

  test("relationship get and delete address exactly the given id", async () => {
    for (const id of ids) {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;
      const client = new FlairClient({ agentId: "test" });
      await client.relationship.get(id);
      await client.relationship.delete(id);
      expect(mockFetch.mock.calls.length).toBe(2);
      for (const call of mockFetch.mock.calls) expect(onlyPathSegment(call, "Relationship")).toBe(id);
    }
  });

  test("relationship write sends its canonical id as one path segment (route check — the id is URL-safe by construction)", async () => {
    // The id is derived (agentId+subject+predicate+object hashed to base64url),
    // so it is URL-safe by construction; this is a ROUTE check that the write
    // sends it as ONE segment after /Relationship/ with no query and no
    // fragment, exactly as get and delete do — NOT an encoding guard (it cannot
    // go red on an interpolation revert, because the id needs no encoding).
    mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = mockFetch as any;
    const client = new FlairClient({ agentId: "test" });
    const expectedId = canonicalRelationshipId("test", "nathan", "manages", "flair");
    await client.relationship.write({ subject: "nathan", predicate: "manages", object: "flair" });
    expect(mockFetch.mock.calls.length).toBe(1);
    expect(onlyPathSegment(mockFetch.mock.calls[0], "Relationship")).toBe(expectedId);
  });

  test("a '.'/'..' id is refused before any request (#1970)", async () => {
    // Percent-encoding leaves '.'/'..' unchanged and URL normalization would
    // collapse '/Memory/.' to '/Memory/' and '/Memory/..' to '/', so such an id
    // cannot address its record: the client refuses it and sends NOTHING.
    for (const bad of [".", ".."]) {
      mockFetch = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
      globalThis.fetch = mockFetch as any;
      const client = new FlairClient({ agentId: "test" });
      await expect(client.memory.get(bad)).rejects.toThrow(/dot-segment/); // assertion: refused, naming the rule
      await expect(client.memory.delete(bad)).rejects.toThrow(/dot-segment/);
      await expect(client.memory.update(bad, "x")).rejects.toThrow(/dot-segment/);
      await expect(client.relationship.get(bad)).rejects.toThrow(/dot-segment/);
      await expect(client.relationship.delete(bad)).rejects.toThrow(/dot-segment/);
      expect(mockFetch.mock.calls.length).toBe(0); // assertion: nothing sent for the refused Memory/Relationship ids
    }
  });
});
