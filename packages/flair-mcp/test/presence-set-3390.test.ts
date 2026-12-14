import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerStdioTools, STDIO_TOOL_HANDLERS } from "../src/adapter-tools.ts";
import { deriveActivity } from "../src/presence.ts";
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
}

function makeCtx() {
  const presenceCalls: Call[] = [];
  const remembered: Array<string | undefined> = [];
  const flair = {
    agentId: "agent-a",
    url: "http://flair.invalid",
    request: async (method: string, path: string, body?: unknown) => {
      // The handler must use the presence poster, not the main client.
      throw new Error(`unexpected main-client call ${method} ${path} ${JSON.stringify(body)}`);
    },
  } as never;
  const presencePoster = {
    request: async (method: string, path: string, body?: unknown) => {
      presenceCalls.push({ method, path, body: body as Record<string, unknown> });
      return { ok: true };
    },
  };
  const ctx = {
    flair,
    agentId: "agent-a",
    heartbeat: () => {},
    rememberTask: (task: string | undefined) => remembered.push(task),
    presencePoster,
  } as unknown as Parameters<(typeof STDIO_TOOL_HANDLERS)[string]>[1];
  return { ctx, presenceCalls, remembered };
}

describe("presence_set (flair#3390)", () => {
  test("presence_set {activity:'waiting', task} reaches the captured POST body exactly", async () => {
    const { ctx, presenceCalls, remembered } = makeCtx();
    const result = await STDIO_TOOL_HANDLERS.presence_set(
      { activity: "waiting", task: "waiting on the design review" },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(presenceCalls).toEqual([
      { method: "POST", path: "/Presence", body: { activity: "waiting", currentTask: "waiting on the design review" } },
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
