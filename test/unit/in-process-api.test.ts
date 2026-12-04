// in-process-api.test.ts — flair#956. Fast unit tests for the Flair facade
// that run without a build step (import from TypeScript source).
//
// The unit tests cover:
//   1. Import shape — Flair is exported from the module
//   2. as() guards — empty, blank, undefined, null, non-string all throw
//   3. Construction — new Flair(server) stores the server
//   4. Admin/Internal — separate, greppable properties exist
//
// The EXPORTS MAP is tested in test/integration/in-process-api.test.ts,
// which imports from "@tpsdev-ai/flair" (the package name) and therefore
// proves that `main` and `exports` in package.json resolve correctly.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Flair, AgentHandle, AdminHandle, InternalHandle, InProcessContextError } from "../../resources/in-process-api.ts";

// A minimal fake server that looks enough like Harper's Server to satisfy
// the facade's resource-resolution path.
function fakeServer(resources?: Record<string, any>) {
  const map = new Map(Object.entries(resources ?? {}));
  return {
    resources: {
      get: (name: string) => map.get(name),
      getMatch: (name: string) => map.get(name),
      keys: () => map.keys(),
    },
  } as any;
}

function fakeResourceEntry(Resource: any) {
  return { Resource, path: "Memory", exportTypes: {}, hasSubPaths: false, relativeURL: "" };
}

describe("Flair (public in-process API)", () => {
  // ── Import shape ───────────────────────────────────────────────────────

  it("exports Flair as a named export", () => {
    expect(Flair).toBeDefined();
    expect(typeof Flair).toBe("function");
  });

  it("exports AgentHandle, AdminHandle, InternalHandle", () => {
    expect(AgentHandle).toBeDefined();
    expect(AdminHandle).toBeDefined();
    expect(InternalHandle).toBeDefined();
  });

  it("re-exports InProcessContextError from the entry point", () => {
    expect(InProcessContextError).toBeDefined();
  });

  // ── Construction ───────────────────────────────────────────────────────

  it("new Flair(server) stores the server (lazy — no resource lookup at construction)", () => {
    const server = fakeServer();
    const flair = new Flair(server);
    expect(flair).toBeInstanceOf(Flair);
  });

  // ── as() guards ────────────────────────────────────────────────────────

  describe("flair.as() — identity guards", () => {
    const server = fakeServer();
    const flair = new Flair(server);

    it("as(\"\") throws InProcessContextError", () => {
      expect(() => flair.as("")).toThrow(InProcessContextError);
    });

    it("as(\" \") throws InProcessContextError (blank)", () => {
      expect(() => flair.as(" ")).toThrow(InProcessContextError);
    });

    it("as(\"   \") throws InProcessContextError (whitespace-only)", () => {
      expect(() => flair.as("   ")).toThrow(InProcessContextError);
    });

    it("as(undefined) throws — not a string", () => {
      // @ts-expect-error — testing the JS guard, not the TS type
      expect(() => flair.as(undefined)).toThrow(InProcessContextError);
    });

    it("as(null) throws — not a string", () => {
      // @ts-expect-error — testing the JS guard, not the TS type
      expect(() => flair.as(null)).toThrow(InProcessContextError);
    });

    it("as(123) throws — not a string", () => {
      // @ts-expect-error — testing the JS guard, not the TS type
      expect(() => flair.as(123)).toThrow(InProcessContextError);
    });

    it("as(\"planner\") returns an AgentHandle with the correct agentId", () => {
      const handle = flair.as("planner");
      expect(handle).toBeInstanceOf(AgentHandle);
      expect(handle.agentId).toBe("planner");
    });
  });

  // ── admin / internal properties ────────────────────────────────────────

  describe("flair.admin", () => {
    const server = fakeServer();
    const flair = new Flair(server);

    it("is an AdminHandle", () => {
      expect(flair.admin).toBeInstanceOf(AdminHandle);
    });

    it("is a property, not a method", () => {
      expect(typeof flair.admin).toBe("object");
    });

    it("returns the same handle on every access (flair#981)", () => {
      expect(flair.admin).toBe(flair.admin);
    });
  });

  describe("flair.internal", () => {
    const server = fakeServer();
    const flair = new Flair(server);

    it("is an InternalHandle", () => {
      expect(flair.internal).toBeInstanceOf(InternalHandle);
    });

    it("is a property, not a method", () => {
      expect(typeof flair.internal).toBe("object");
    });
  });

  // ── Resource-not-found error ───────────────────────────────────────────

  describe("resource resolution error", () => {
    it("throws with a helpful message when Flair is not loaded", async () => {
      const server = fakeServer(); // empty — no resources registered
      const flair = new Flair(server);
      const handle = flair.as("test-agent");
      await expect(handle.memory.write("hello")).rejects.toThrow(
        /Flair is not loaded in this Harper instance/,
      );
    });

    it("names the missing resource", async () => {
      const server = fakeServer(); // empty
      const flair = new Flair(server);
      const handle = flair.as("test-agent");
      await expect(handle.memory.write("hello")).rejects.toThrow(/Memory/);
    });

    it("lists available resources when some are registered", async () => {
      // Register a non-Memory resource so the error lists what IS there
      const server = fakeServer({
        Agent: fakeResourceEntry(class {}),
        Health: fakeResourceEntry(class {}),
      });
      const flair = new Flair(server);
      const handle = flair.as("test-agent");
      await expect(handle.memory.write("hello")).rejects.toThrow(/Agent, Health/);
    });
  });
});

// ─── flair#3068 — error responses reject ─────────────────────────────────────
//
// The facade's reads resolve to what they document. A refusal from the
// resource (a `Response` or an `{ error, status }` object) rejects instead of
// resolving to something a caller could mistake for a record. A 404 is the one
// exception: `memory.get()` resolves it to `null`.

function memoryReadStub(getImpl: (id: string, ctx: any) => any) {
  return fakeResourceEntry(
    class MemoryStub {
      static async get(id: string, ctx: any) {
        return getImpl(id, ctx);
      }
    },
  );
}

function agentReadStub(getImpl: (id: string, ctx: any) => any) {
  return fakeResourceEntry(
    class AgentStub {
      static async get(id: string, ctx: any) {
        return getImpl(id, ctx);
      }
    },
  );
}

describe("flair#3068 — recall() rejects on an error response", () => {
  it("rejects a 429 Response with the error and its status", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), { status: 429 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/rate_limit_exceeded.*HTTP 429/);
  });

  it("rejects an { error, status } object instead of resolving to it", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return { error: "bad", status: 500 };
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/bad.*HTTP 500/);
  });

  it("rejects a 429 Response whose body also carries an empty results array", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response(JSON.stringify({ error: "rate_limit_exceeded", results: [] }), { status: 429 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/rate_limit_exceeded.*HTTP 429/);
  });

  it("rejects a 429 Response whose body claims a 200 status and carries an empty results array", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response(JSON.stringify({ error: "x", status: 200, results: [] }), { status: 429 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/x.*HTTP 429/);
  });

  it("rejects a failing Response whose body is not JSON, with the response's status", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response("<html>bad gateway</html>", { status: 503 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/request failed.*HTTP 503/);
  });

  it("rejects a plain failure envelope whose body also carries an empty results array", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return { error: "rate_limit_exceeded", status: 429, results: [] };
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/rate_limit_exceeded.*HTTP 429/);
  });

  it("resolves a 200 Response carrying a results envelope", async () => {
    const rows = [{ id: "m-1", content: "deploy schedule", score: 0.9, agentId: "planner" }];
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response(JSON.stringify({ results: rows }), { status: 200 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).resolves.toEqual(rows);
  });

  it("resolves a 200 Response carrying a bare array", async () => {
    const rows = [{ id: "m-1", content: "deploy schedule", score: 0.9, agentId: "planner" }];
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return new Response(JSON.stringify(rows), { status: 200 });
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).resolves.toEqual(rows);
  });

  it("resolves a plain successful results envelope", async () => {
    const rows = [{ id: "m-1", content: "deploy schedule", score: 0.9, agentId: "planner" }];
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return { results: rows };
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).resolves.toEqual(rows);
  });

  it("rejects a response that carries no results", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            return { unexpected: true };
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/unexpected response/);
  });

  it("rejects when the search read throws", async () => {
    const server = fakeServer({
      SemanticSearch: fakeResourceEntry(
        class {
          async post() {
            throw new Error("storage unavailable");
          }
        },
      ),
    });
    await expect(new Flair(server).as("planner").recall("q")).rejects.toThrow(/storage unavailable/);
  });
});

describe("flair#3068 — memory.get() rejects on an error response", () => {
  it("rejects a 503 Response for an agent and for admin, and a 404 still resolves to null", async () => {
    const server = fakeServer({
      Memory: memoryReadStub((id) =>
        id === "missing" ? new Response(JSON.stringify({ error: "not found" }), { status: 404 }) : new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }),
      ),
    });
    const flair = new Flair(server);
    await expect(flair.as("planner").memory.get("m-1")).rejects.toThrow(/HTTP 503/);
    await expect(flair.admin.memory.get("m-1")).rejects.toThrow(/HTTP 503/);
    await expect(flair.as("planner").memory.get("missing")).resolves.toBeNull();
    await expect(flair.admin.memory.get("missing")).resolves.toBeNull();
  });

  it("rejects an { error, status } object instead of resolving to it", async () => {
    const server = fakeServer({
      Memory: memoryReadStub((id) =>
        id === "missing" ? { error: "not found", status: 404 } : { error: "unavailable", status: 503 },
      ),
    });
    const flair = new Flair(server);
    await expect(flair.as("planner").memory.get("m-1")).rejects.toThrow(/HTTP 503/);
    await expect(flair.admin.memory.get("m-1")).rejects.toThrow(/HTTP 503/);
    await expect(flair.as("planner").memory.get("missing")).resolves.toBeNull();
  });

  it("rejects when the storage read throws", async () => {
    const server = fakeServer({
      Memory: memoryReadStub(() => {
        throw new Error("storage unavailable");
      }),
    });
    const flair = new Flair(server);
    await expect(flair.as("planner").memory.get("m-1")).rejects.toThrow(/storage unavailable/);
    await expect(flair.admin.memory.get("m-1")).rejects.toThrow(/storage unavailable/);
  });

  it("applies the same row whitelist: a matching row resolves, a non-row result rejects", async () => {
    const row: any = { id: "m-1", content: "x", agentId: "planner" };
    await expect(new Flair(fakeServer({ Memory: memoryReadStub(() => row) })).as("planner").memory.get("m-1")).resolves.toEqual(row);

    for (const bad of [[], {}, { id: "other", content: "x" }, "x", 0, true, new Error("boom")]) {
      const server = fakeServer({ Memory: memoryReadStub(() => bad) });
      await expect(new Flair(server).as("planner").memory.get("m-1")).rejects.toThrow();
    }
  });
});

describe("flair#3236 — admin.principal() classifies the Agent read result", () => {
  const ENV = "FLAIR_ADMIN_AGENTS";
  let savedAdminAgents: string | undefined;

  beforeEach(() => {
    savedAdminAgents = process.env[ENV];
    delete process.env[ENV];
  });

  afterEach(() => {
    if (savedAdminAgents === undefined) delete process.env[ENV];
    else process.env[ENV] = savedAdminAgents;
  });

  // A read result is a ROW, ABSENT, or a rejection. Each case runs against a
  // configured id (FLAIR_ADMIN_AGENTS names it) and a plain id.
  type Outcome = "row" | "absent" | "reject";
  interface Case {
    label: string;
    read: (id: string) => any;
    outcome: Outcome;
    configured?: { exists: boolean; admin: boolean; active: boolean };
    plain?: { exists: boolean; admin: boolean; active: boolean };
  }

  const otherId = "someone-else";
  const absentPlain = { exists: false, admin: false, active: false };
  const absentConfigured = { exists: false, admin: true, active: false };
  const plainRowPlain = { exists: true, admin: false, active: true };
  const plainRowConfigured = { exists: true, admin: true, active: true };

  const cases: Case[] = [
    { label: "a plain row", read: (id) => ({ id, role: "researcher", status: "active" }), outcome: "row", plain: plainRowPlain, configured: plainRowConfigured },
    {
      label: "a null-prototype row",
      read: (id) => Object.assign(Object.create(null), { id, role: "researcher", status: "active" }),
      outcome: "row",
      plain: plainRowPlain,
      configured: plainRowConfigured,
    },
    { label: "null", read: () => null, outcome: "absent", plain: absentPlain, configured: absentConfigured },
    { label: "undefined", read: () => undefined, outcome: "absent", plain: absentPlain, configured: absentConfigured },
    { label: "a 404 Response", read: () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }), outcome: "absent", plain: absentPlain, configured: absentConfigured },
    { label: "{ error, status: 404 }", read: () => ({ error: "not found", status: 404 }), outcome: "absent", plain: absentPlain, configured: absentConfigured },
    { label: "{ error } with no status", read: () => ({ error: "unavailable" }), outcome: "reject" },
    { label: "{ error, status: 500 }", read: () => ({ error: "x", status: 500 }), outcome: "reject" },
    { label: "a 503 Response", read: () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }), outcome: "reject" },
    {
      label: "a throw",
      read: () => {
        throw new Error("storage unavailable");
      },
      outcome: "reject",
    },
    { label: "[]", read: () => [], outcome: "reject" },
    { label: '"x"', read: () => "x", outcome: "reject" },
    { label: "0", read: () => 0, outcome: "reject" },
    { label: "true", read: () => true, outcome: "reject" },
    { label: "{}", read: () => ({}), outcome: "reject" },
    { label: "{ id: <other> }", read: () => ({ id: otherId, role: "researcher" }), outcome: "reject" },
    { label: '{ id: <requested>, error: "x" }', read: (id) => ({ id, error: "x" }), outcome: "reject" },
    { label: "a returned Error", read: () => new Error("boom"), outcome: "reject" },
    { label: "a row that only mirrors admin: true", read: (id) => ({ id, role: "researcher", admin: true, status: "active" }), outcome: "row", plain: plainRowPlain, configured: plainRowConfigured },
    { label: 'a row with status "suspended"', read: (id) => ({ id, role: "researcher", status: "suspended" }), outcome: "row", plain: { exists: true, admin: false, active: false }, configured: { exists: true, admin: true, active: false } },
    { label: "a row with an explicit null status", read: (id) => ({ id, role: "researcher", status: null }), outcome: "row", plain: { exists: true, admin: false, active: false }, configured: { exists: true, admin: true, active: false } },
    { label: "a row with an absent status", read: (id) => ({ id, role: "researcher" }), outcome: "row", plain: { exists: true, admin: false, active: true }, configured: { exists: true, admin: true, active: true } },
  ];

  const identities = [
    { label: "configured id", agentId: "planner", configured: true },
    { label: "plain id", agentId: "plain", configured: false },
  ] as const;

  it("maps every read-result shape to a row, an absent verdict, or a rejection", async () => {
    for (const identity of identities) {
      if (identity.configured) process.env[ENV] = identity.agentId;
      else delete process.env[ENV];

      for (const testCase of cases) {
        const server = fakeServer({ Agent: agentReadStub((id) => testCase.read(id)) });
        const where = `${testCase.label} for a ${identity.label}`;
        const call = new Flair(server).admin.principal(identity.agentId);
        try {
          if (testCase.outcome === "reject") {
            await expect(call).rejects.toThrow();
          } else {
            const expected = identity.configured ? testCase.configured : testCase.plain;
            if (!expected) throw new Error(`${where}: table row has no expected verdict`);
            await expect(call).resolves.toEqual(expected);
          }
        } catch (error) {
          throw new Error(`${where}: ${(error as Error).message}`);
        }
      }
    }
  });
});

describe("flair#3068 — memory.search() rejects on an error response", () => {
  function searchStub(searchImpl: () => any) {
    return fakeResourceEntry(
      class MemoryStub {
        async search() {
          return searchImpl();
        }
      },
    );
  }

  it("rejects a 503 Response with the error and its status", async () => {
    const server = fakeServer({
      Memory: searchStub(() => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })),
    });
    await expect(new Flair(server).as("planner").memory.search()).rejects.toThrow(/unavailable.*HTTP 503/);
  });

  it("rejects an { error, status } object instead of resolving to it", async () => {
    const server = fakeServer({
      Memory: searchStub(() => ({ error: "bad", status: 500 })),
    });
    await expect(new Flair(server).as("planner").memory.search()).rejects.toThrow(/bad.*HTTP 500/);
  });

  it("rejects a 429 Response whose body claims a 200 status and carries an empty results array", async () => {
    const server = fakeServer({
      Memory: searchStub(() => new Response(JSON.stringify({ error: "x", status: 200, results: [] }), { status: 429 })),
    });
    await expect(new Flair(server).as("planner").memory.search()).rejects.toThrow(/x.*HTTP 429/);
  });

  it("rejects a failing Response whose body is not JSON, with the response's status", async () => {
    const server = fakeServer({
      Memory: searchStub(() => new Response("<html>bad gateway</html>", { status: 503 })),
    });
    await expect(new Flair(server).as("planner").memory.search()).rejects.toThrow(/request failed.*HTTP 503/);
  });

  it("rejects when the search read throws", async () => {
    const server = fakeServer({
      Memory: searchStub(() => {
        throw new Error("storage unavailable");
      }),
    });
    await expect(new Flair(server).as("planner").memory.search()).rejects.toThrow(/storage unavailable/);
  });
});

// ─── flair#3068 — the search limit has two halves ───────────────────────────
//
// `memory.search({ limit })` forwards the limit to the resource query AND caps
// what resolves back, because the resource may yield more rows than the limit
// it was handed. The stub below ignores `query.limit` and always yields five
// rows, as an array or as an async iterable.

function recordingMemorySearch(makeRows: () => any) {
  const calls: any[] = [];
  const entry = fakeResourceEntry(
    class MemoryStub {
      async search(query: any) {
        calls.push(query);
        return makeRows();
      }
    },
  );
  return { entry, calls };
}

const fiveRows = () => [1, 2, 3, 4, 5].map((n) => ({ id: `row-${n}`, agentId: "planner", content: `row ${n}` }));

describe("flair#3068 — memory.search() forwards and caps the limit", () => {
  it("forwards limit to the query and caps an array result", async () => {
    const { entry, calls } = recordingMemorySearch(() => fiveRows());
    const rows = await new Flair(fakeServer({ Memory: entry })).as("planner").memory.search({ limit: 2 });
    expect(calls[0]?.limit).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.id)).toEqual(["row-1", "row-2"]);
  });

  it("forwards limit to the query and caps an async-iterable result", async () => {
    const { entry, calls } = recordingMemorySearch(() =>
      (async function* () {
        for (const row of fiveRows()) yield row;
      })(),
    );
    const rows = await new Flair(fakeServer({ Memory: entry })).as("planner").memory.search({ limit: 2 });
    expect(calls[0]?.limit).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.id)).toEqual(["row-1", "row-2"]);
  });

  it("limit: 0 resolves to an empty array without reading", async () => {
    const { entry, calls } = recordingMemorySearch(() => fiveRows());
    const rows = await new Flair(fakeServer({ Memory: entry })).as("planner").memory.search({ limit: 0 });
    expect(rows).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
