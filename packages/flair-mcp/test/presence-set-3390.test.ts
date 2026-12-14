import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FlairClient } from "@tpsdev-ai/flair-client";
import { registerStdioTools, STDIO_TOOL_HANDLERS, type AdapterContext } from "../src/adapter-tools.ts";
import { deriveActivity, type PresencePoster } from "../src/presence.ts";
import { NATIVE_TOOL_DESCRIPTORS, STDIO_TOOL_DESCRIPTORS, descriptorNames } from "../src/tool-descriptors/index.js";
import { serverInfo } from "../src/version.ts";
import { TOOLS } from "../../../resources/mcp-tools.ts";

/**
 * flair#3390 slice 1 — the explicit stdio `presence_set` tool.
 *
 * It posts through the presence client, outside the heartbeat rate limit, and
 * stays off the HTTP /mcp curated surface.
 */

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  opts?: { requireSigningKey?: boolean };
}

function makeCtx(poster?: PresencePoster, initialTask?: string) {
  const presenceCalls: Call[] = [];
  const remembered: Array<string | undefined> = [];
  let cachedTask = initialTask;
  const flair = {
    agentId: "agent-a",
    url: "http://flair.invalid",
    request: async (method: string, path: string, body?: unknown) => {
      // The handler must use the presence poster, not the main client.
      throw new Error(`unexpected main-client call ${method} ${path} ${JSON.stringify(body)}`);
    },
  } as never;
  const presencePoster: PresencePoster = poster ?? {
    request: async <T = unknown>(
      method: string,
      path: string,
      body?: unknown,
      opts?: { requireSigningKey?: boolean },
    ) => {
      presenceCalls.push({ method, path, body: body as Record<string, unknown>, opts });
      return { ok: true, agentId: "agent-a" } as T;
    },
  };
  const ctx = {
    flair,
    agentId: "agent-a",
    heartbeat: () => {},
    rememberTask: (task: string | undefined) => {
      remembered.push(task);
      cachedTask = task;
    },
    presencePoster,
  } as unknown as AdapterContext;
  return { ctx, presenceCalls, remembered, cachedTask: () => cachedTask };
}

function startMockServer(
  handler: (req: { method?: string; url?: string }, body: string) => unknown,
): Promise<{ server: Server; url: string; requests: Array<{ method?: string; url?: string; body: string }> }> {
  const requests: Array<{ method?: string; url?: string; body: string }> = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body });
        const answer = handler(req, body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await stopServer(server);
});

describe("presence_set (flair#3390)", () => {
  test("presence_set {activity:'waiting', task} reaches the captured POST body exactly", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set(
      { activity: "waiting", task: "waiting on the design review" },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(presenceCalls).toEqual([
      {
        method: "POST",
        path: "/Presence",
        body: { activity: "waiting", currentTask: "waiting on the design review" },
        opts: { requireSigningKey: true },
      },
    ]);
    expect(remembered).toEqual(["waiting on the design review"]);
  });

  test("presence_set is listed on stdio by the running server", async () => {
    const server = new McpServer(serverInfo());
    const { ctx } = makeCtx();
    const registered = registerStdioTools(server, ctx);
    expect(registered).toContain("presence_set");

    const client = new Client({ name: "flair-mcp-presence-set-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain("presence_set");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("presence_set is absent from the HTTP /mcp curated tool set", () => {
    expect(descriptorNames(STDIO_TOOL_DESCRIPTORS)).toContain("presence_set");
    expect(descriptorNames(NATIVE_TOOL_DESCRIPTORS)).not.toContain("presence_set");
    expect(Object.keys(TOOLS)).not.toContain("presence_set");
  });

  test("deriveActivity keeps its existing mappings and never returns waiting", () => {
    expect(deriveActivity()).toBe("coding");
    expect(deriveActivity({ surface: "review-session" })).toBe("reviewing");
    expect(deriveActivity({ surface: "planning-session" })).toBe("planning");
    expect(deriveActivity({ surface: "incident-response" })).toBe("debugging");
    expect(deriveActivity({ surface: "waiting-room" })).toBe("coding");
  });
});

describe("presence_set identity acknowledgement (flair#3390)", () => {
  test("a client with only Basic credentials refuses before any request", async () => {
    const { server, url, requests } = await startMockServer(() => ({ ok: true, agentId: "agent-a" }));
    servers.push(server);
    const poster = new FlairClient({
      agentId: "agent-a",
      url,
      keyPath: "/nonexistent/flair-3390/agent-a.key",
      adminUser: "admin",
      adminPassword: "admin",
    });
    const { ctx, remembered } = makeCtx(poster);
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "hold" }, ctx);
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
    expect(remembered).toEqual([]);
  });

  test("a response for a different agent is an error and records no task", async () => {
    const poster: PresencePoster = {
      request: async <T = unknown>() => ({ ok: true, agentId: "agent-b" }) as T,
    };
    const { ctx, remembered, cachedTask } = makeCtx(poster, "previous");
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "hold" }, ctx);
    expect(result.isError).toBe(true);
    expect(remembered).toEqual([]);
    expect(cachedTask()).toBe("previous");
  });

  for (const [label, acknowledgement] of [
    ["ok false", { ok: false, agentId: "agent-a" }],
    ["no ok", { agentId: "agent-a" }],
    ['ok "true"', { ok: "true", agentId: "agent-a" }],
  ] as const) {
    test(`a configured-agent response with ${label} is an error and records no task`, async () => {
      const poster: PresencePoster = {
        request: async <T = unknown>() => acknowledgement as unknown as T,
      };
      const { ctx, remembered, cachedTask } = makeCtx(poster, "previous");
      const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "hold" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).not.toContain("Presence set to");
      expect(remembered).toEqual([]);
      expect(cachedTask()).toBe("previous");
    });
  }

  test("an empty response is an error and records no task", async () => {
    const poster: PresencePoster = { request: async <T = unknown>() => ({}) as T };
    const { ctx, remembered, cachedTask } = makeCtx(poster, "previous");
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "hold" }, ctx);
    expect(result.isError).toBe(true);
    expect(remembered).toEqual([]);
    expect(cachedTask()).toBe("previous");
  });

  test("a rejected request is an error and records no task", async () => {
    const poster: PresencePoster = {
      request: async () => {
        throw new Error("POST /Presence failed (500)");
      },
    };
    const { ctx, remembered, cachedTask } = makeCtx(poster, "previous");
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "hold" }, ctx);
    expect(result.isError).toBe(true);
    expect(remembered).toEqual([]);
    expect(cachedTask()).toBe("previous");
  });
});

describe("presence_set argument validation (flair#3390)", () => {
  for (const activity of ["coding", "reviewing", "planning", "debugging", "waiting", "idle"] as const) {
    test(`accepts '${activity}' and sends exactly that activity and task`, async () => {
      const { ctx, presenceCalls, remembered } = makeCtx();
      const result = await STDIO_TOOL_HANDLERS.presence_set({ activity, task: "a task" }, ctx);
      expect(result.isError).toBeUndefined();
      expect(presenceCalls).toEqual([
        { method: "POST", path: "/Presence", body: { activity, currentTask: "a task" }, opts: { requireSigningKey: true } },
      ]);
      expect(remembered).toEqual(["a task"]);
    });
  }

  test("refuses an unknown activity with zero requests and no recorded task", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "sleeping", task: "napping" }, ctx);
    expect(result.isError).toBe(true);
    expect(presenceCalls).toHaveLength(0);
    expect(remembered).toEqual([]);
  });

  test("refuses a missing activity with zero requests and no recorded task", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set({}, ctx);
    expect(result.isError).toBe(true);
    expect(presenceCalls).toHaveLength(0);
    expect(remembered).toEqual([]);
  });

  test("refuses a non-string task and says the task must be a string", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "coding", task: 42 }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("task must be a string");
    expect(presenceCalls).toHaveLength(0);
    expect(remembered).toEqual([]);
  });

  test("accepts a 200-unit task and refuses a 201-unit task", async () => {
    const accepted = makeCtx();
    const ok = await STDIO_TOOL_HANDLERS.presence_set({ activity: "coding", task: "a".repeat(200) }, accepted.ctx);
    expect(ok.isError).toBeUndefined();
    expect(accepted.presenceCalls[0].body).toEqual({ activity: "coding", currentTask: "a".repeat(200) });

    const refused = makeCtx();
    const bad = await STDIO_TOOL_HANDLERS.presence_set({ activity: "coding", task: "a".repeat(201) }, refused.ctx);
    expect(bad.isError).toBe(true);
    expect(refused.presenceCalls).toHaveLength(0);
    expect(refused.remembered).toEqual([]);
  });

  test("counts the limit in UTF-16 code units: 100 supplementary characters pass, 101 fail", async () => {
    const hundred = "\u{1F600}".repeat(100);
    const accepted = makeCtx();
    const ok = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: hundred }, accepted.ctx);
    expect(hundred.length).toBe(200);
    expect(ok.isError).toBeUndefined();
    expect(accepted.presenceCalls[0].body).toEqual({ activity: "waiting", currentTask: hundred });

    const refused = makeCtx();
    const bad = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "\u{1F600}".repeat(101) }, refused.ctx);
    expect(bad.isError).toBe(true);
    expect(refused.presenceCalls).toHaveLength(0);
    expect(refused.remembered).toEqual([]);
  });

  test("the real SDK refuses 'sleeping' and a 201-unit task with zero requests", async () => {
    const server = new McpServer(serverInfo());
    const { ctx, presenceCalls, remembered } = makeCtx();
    registerStdioTools(server, ctx);
    const client = new Client({ name: "flair-mcp-presence-set-sdk-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const sleeping = await client.callTool({ name: "presence_set", arguments: { activity: "sleeping" } });
      expect(sleeping.isError).toBe(true);
      const tooLong = await client.callTool({
        name: "presence_set",
        arguments: { activity: "coding", task: "a".repeat(201) },
      });
      expect(tooLong.isError).toBe(true);
      expect(presenceCalls).toHaveLength(0);
      expect(remembered).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("presence_set advertised schema (flair#3390)", () => {
  async function withClient(run: (client: Client) => Promise<void>) {
    const server = new McpServer(serverInfo());
    const { ctx } = makeCtx();
    registerStdioTools(server, ctx);
    const client = new Client({ name: "flair-mcp-presence-set-schema-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await run(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  test("listTools advertises the full vocabulary, a required activity and an optional 200-unit task", async () => {
    await withClient(async (client) => {
      const listed = await client.listTools();
      const tool = listed.tools.find((entry) => entry.name === "presence_set");
      expect(tool).toBeDefined();
      const schema = tool!.inputSchema as unknown as {
        required?: string[];
        properties: {
          activity: { type: string; enum: string[] };
          task: { type: string; maxLength?: number };
        };
      };
      expect(schema.required).toEqual(["activity"]);
      expect(schema.properties.activity.type).toBe("string");
      expect(schema.properties.activity.enum).toEqual([
        "coding",
        "reviewing",
        "planning",
        "debugging",
        "waiting",
        "idle",
      ]);
      expect(schema.properties.task.type).toBe("string");
      expect(schema.properties.task.maxLength).toBe(200);
    });
  });

  test("callTool accepts every activity and rejects a missing activity or a non-string task", async () => {
    await withClient(async (client) => {
      for (const activity of ["coding", "reviewing", "planning", "debugging", "waiting", "idle"]) {
        const result = await client.callTool({ name: "presence_set", arguments: { activity } });
        expect(result.isError).toBeFalsy();
      }
      const missing = await client.callTool({ name: "presence_set", arguments: {} });
      expect(missing.isError).toBe(true);
      const nonString = await client.callTool({ name: "presence_set", arguments: { activity: "coding", task: 42 } });
      expect(nonString.isError).toBe(true);
    });
  });

  test("callTool accepts 200 ASCII units and refuses 201; accepts 100 supplementary characters and refuses 101", async () => {
    await withClient(async (client) => {
      const ascii200 = await client.callTool({ name: "presence_set", arguments: { activity: "coding", task: "a".repeat(200) } });
      expect(ascii200.isError).toBeFalsy();
      const ascii201 = await client.callTool({ name: "presence_set", arguments: { activity: "coding", task: "a".repeat(201) } });
      expect(ascii201.isError).toBe(true);

      const supp100 = await client.callTool({
        name: "presence_set",
        arguments: { activity: "waiting", task: "\u{1F600}".repeat(100) },
      });
      expect(supp100.isError).toBeFalsy();
      const supp101 = await client.callTool({
        name: "presence_set",
        arguments: { activity: "waiting", task: "\u{1F600}".repeat(101) },
      });
      expect(supp101.isError).toBe(true);
    });
  });
});

describe("presence_set acknowledgement and task retention (flair#3390)", () => {
  test("acknowledges an ordinary task with the normalized text and structuredContent", async () => {
    const { ctx } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "coding", task: "write the fix" }, ctx);
    expect(result.content[0].text).toBe("Presence set to coding: write the fix");
    expect(result.structuredContent).toEqual({ activity: "coding", currentTask: "write the fix" });
  });

  test("acknowledges omitted, empty and whitespace-only tasks as no task", async () => {
    for (const args of [{ activity: "idle" }, { activity: "idle", task: "" }, { activity: "idle", task: "   " }]) {
      const { ctx, presenceCalls, remembered } = makeCtx();
      const result = await STDIO_TOOL_HANDLERS.presence_set(args, ctx);
      expect(result.content[0].text).toBe("Presence set to idle");
      expect(result.structuredContent).toEqual({ activity: "idle", currentTask: null });
      expect(presenceCalls[0].body).toEqual({ activity: "idle" });
      expect(remembered).toEqual([undefined]);
    }
  });

  test("trims a padded task for the request, acknowledgement, structuredContent and cache", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "waiting", task: "  hold the line  " }, ctx);
    expect(presenceCalls[0].body).toEqual({ activity: "waiting", currentTask: "hold the line" });
    expect(result.content[0].text).toBe("Presence set to waiting: hold the line");
    expect(result.structuredContent).toEqual({ activity: "waiting", currentTask: "hold the line" });
    expect(remembered).toEqual(["hold the line"]);
  });

  test("a taskless call clears the cached task", async () => {
    const { ctx, cachedTask } = makeCtx(undefined, "old task");
    const result = await STDIO_TOOL_HANDLERS.presence_set({ activity: "idle" }, ctx);
    expect(result.isError).toBeUndefined();
    expect(cachedTask()).toBeUndefined();
  });
});
