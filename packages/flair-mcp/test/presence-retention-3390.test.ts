import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * flair#3390 — the explicit presence write feeds the ordinary heartbeat.
 *
 * Drives the wired stdio server (runMcp) through the MCP SDK against a stand-in
 * HTTP server, so the in-process task cache is the one the shipped server uses.
 */

const PKG = join(import.meta.dir, "..");
const ENTRY = join(PKG, "src", "index.ts");
const AGENT = "agent-a";

interface Started {
  client: Client;
  transport: StdioClientTransport;
  server: Server;
  home: string;
}

const started: Started[] = [];

afterEach(async () => {
  for (const item of started.splice(0)) {
    await item.client.close().catch(() => {});
    await item.transport.close().catch(() => {});
    await new Promise<void>((resolve) => item.server.close(() => resolve()));
    rmSync(item.home, { recursive: true, force: true });
  }
});

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for the expected request");
}

async function startServer(): Promise<{
  client: Client;
  presence: Array<Record<string, unknown>>;
  failNext: { value: boolean };
}> {
  const presence: Array<Record<string, unknown>> = [];
  const failNext = { value: false };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://presence-retention-mock.local");
    try {
      if (req.method === "POST" && url.pathname === "/Presence") {
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        if (failNext.value) {
          failNext.value = false;
          json(res, 500, { error: "internal_error" });
          return;
        }
        presence.push(body);
        json(res, 200, { ok: true, agentId: AGENT });
        return;
      }
      if (req.method === "POST" && url.pathname === "/RecordUsage") {
        await readBody(req);
        json(res, 200, { recorded: true });
        return;
      }
      json(res, 404, { error: `unhandled ${req.method} ${url.pathname}` });
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind a TCP port");
  const url = `http://127.0.0.1:${address.port}`;

  const home = mkdtempSync(join(tmpdir(), "flair-presence-retention-"));
  const keys = join(home, "keys");
  mkdirSync(keys, { recursive: true });
  const keyPath = join(keys, `${AGENT}.key`);
  writeFileSync(keyPath, randomBytes(32));
  chmodSync(keyPath, 0o600);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: PKG,
    stderr: "pipe",
    env: {
      ...getDefaultEnvironment(),
      HOME: home,
      FLAIR_AGENT_ID: AGENT,
      FLAIR_KEY_PATH: keyPath,
      FLAIR_URL: url,
      FLAIR_MCP_PARENT_POLL_MS: "30000",
    },
  });
  const client = new Client({ name: "presence-retention-3390", version: "0.0.0" });
  await client.connect(transport);
  started.push({ client, transport, server, home });
  return { client, presence, failNext };
}

describe("presence_set task retention through the wired stdio server (flair#3390)", () => {
  test("an explicit task is carried by the next ordinary heartbeat", async () => {
    const { client, presence } = await startServer();
    const set = await client.callTool({ name: "presence_set", arguments: { activity: "waiting", task: "hold for review" } });
    expect(set.isError).toBeFalsy();
    expect(presence).toHaveLength(1);

    await client.callTool({ name: "record_usage", arguments: { memoryId: "memory-a" } });
    await waitFor(() => presence.length === 2);
    expect(presence[1]).toEqual({ activity: "coding", currentTask: "hold for review" });
  }, 30_000);

  test("two explicit calls inside one heartbeat interval both post", async () => {
    const { client, presence } = await startServer();
    await client.callTool({ name: "presence_set", arguments: { activity: "waiting", task: "first task" } });
    await client.callTool({ name: "presence_set", arguments: { activity: "waiting", task: "second task" } });
    expect(presence).toEqual([
      { activity: "waiting", currentTask: "first task" },
      { activity: "waiting", currentTask: "second task" },
    ]);
  }, 30_000);

  test("a failed explicit write leaves the previous task in the next heartbeat", async () => {
    const { client, presence, failNext } = await startServer();
    await client.callTool({ name: "presence_set", arguments: { activity: "waiting", task: "previous task" } });
    expect(presence).toEqual([{ activity: "waiting", currentTask: "previous task" }]);

    failNext.value = true;
    const failed = await client.callTool({ name: "presence_set", arguments: { activity: "idle" } });
    expect(failed.isError).toBe(true);

    await client.callTool({ name: "record_usage", arguments: { memoryId: "memory-b" } });
    await waitFor(() => presence.length === 2);
    expect(presence[1]).toEqual({ activity: "coding", currentTask: "previous task" });
  }, 30_000);

  test("a taskless explicit call clears the task the next heartbeat sends", async () => {
    const { client, presence } = await startServer();
    await client.callTool({ name: "presence_set", arguments: { activity: "waiting", task: "clear me" } });
    await client.callTool({ name: "presence_set", arguments: { activity: "idle" } });
    expect(presence).toEqual([
      { activity: "waiting", currentTask: "clear me" },
      { activity: "idle" },
    ]);

    await client.callTool({ name: "record_usage", arguments: { memoryId: "memory-c" } });
    await waitFor(() => presence.length === 3);
    expect(presence[2]).toEqual({ activity: "coding" });
  }, 30_000);
});
