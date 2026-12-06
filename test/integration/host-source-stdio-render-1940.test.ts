/**
 * host-source-stdio-render-1940.test.ts — flair#1940 slice 3b.
 *
 * Real-Harper coverage that the stdio MCP adapter renders what the server
 * returns: the author attribution and the gated host-source citation. The
 * reader's own unsourced memory carries neither; a teammate's memory is
 * attributed; a pointer the reader may not see renders `[via withheld]`; and
 * a record-scoped pointer renders its citation. The raw pointer id is never
 * rendered for the withheld case.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarperInstance, startHarper, stopHarper, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { FlairClient } from "../../packages/flair-client/src/client";
import { STDIO_TOOL_HANDLERS } from "../../packages/flair-mcp/src/adapter-tools.ts";

interface TestAgent {
  id: string;
  publicKey: string;
  secretKey: Uint8Array;
}

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

async function registerAgent(harper: HarperInstance, agent: TestAgent): Promise<void> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({
      operation: "insert",
      database: "flair",
      table: "Agent",
      records: [{ id: agent.id, name: agent.id, role: "agent", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
    }),
  });
  expect(res.status, `Agent insert for ${agent.id} returned ${res.status}`).toBe(200);
}

let harper: HarperInstance;
let keyDir: string;

function ctxFor(flair: FlairClient, agentId: string) {
  return { flair, agentId, heartbeat: () => {}, rememberTask: () => {} };
}

async function searchText(flair: FlairClient, agentId: string, query: string, limit?: number): Promise<string> {
  const res = await STDIO_TOOL_HANDLERS.memory_search({ query, ...(limit === undefined ? {} : { limit }) }, ctxFor(flair, agentId) as any);
  return res.content[0].text;
}

async function getText(flair: FlairClient, agentId: string, id: string): Promise<string> {
  const res = await STDIO_TOOL_HANDLERS.memory_get({ id }, ctxFor(flair, agentId) as any);
  return res.content[0].text;
}

describe("flair#1940 slice 3b — stdio memory_search and memory_get render provenance (real Harper)", () => {
  beforeAll(async () => {
    harper = await startHarper();
    keyDir = await mkdtemp(join(tmpdir(), "flair-1940-3b-keys-"));
  }, 240_000);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
    if (keyDir) await rm(keyDir, { recursive: true, force: true, maxRetries: 4 });
  }, HARPER_STOP_BUDGET_MS);

  async function clientFor(agent: TestAgent): Promise<FlairClient> {
    await registerAgent(harper, agent);
    const keyPath = join(keyDir, `${agent.id}.key`);
    // loadPrivateKey() treats an exactly-32-byte file as a raw Ed25519 seed.
    await writeFile(keyPath, Buffer.from(agent.secretKey.slice(0, 32)));
    return new FlairClient({ agentId: agent.id, url: harper.httpURL, keyPath });
  }

  test("r1 — the author sees the pointer citation and no self-attribution", async () => {
    const a = mkAgent(`agent-a-${randomUUID()}`);
    const clientA = await clientFor(a);
    const id = `row-${randomUUID()}`;
    const hostSource = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };
    await clientA.memory.write("a sourced note about the deploy pipeline", { id, hostSource, visibility: "shared" });

    const searched = await searchText(clientA, a.id, "sourced note deploy pipeline");
    expect(searched).toContain("[via openclaw/run run-1a2b (unverified)]");
    expect(searched).not.toContain(`[via ${a.id}]`);
    const got = await getText(clientA, a.id, id);
    expect(got).toContain("[via openclaw/run run-1a2b (unverified)]");
    expect(got).not.toContain(`[via ${a.id}]`);

    const found = await clientA.memory.search("sourced note deploy pipeline", { limit: 10 });
    const hit = found.find((r) => r.id === id);
    expect(hit, `search must return ${id}`).toBeTruthy();
    expect(hit?.provenance, "search() must return provenance").toBeTruthy();
  }, 120_000);

  test("r2 — a teammate is attributed and sees the withheld marker, never the id", async () => {
    const a = mkAgent(`agent-a-${randomUUID()}`);
    const b = mkAgent(`agent-b-${randomUUID()}`);
    const clientA = await clientFor(a);
    const clientB = await clientFor(b);
    const id = `row-${randomUUID()}`;
    const hostSource = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };
    await clientA.memory.write("a shared note about the observability stack", { id, hostSource, visibility: "shared" });

    const searched = await searchText(clientB, b.id, "shared note observability stack");
    expect(searched).toContain(`[via ${a.id}]`);
    expect(searched).toContain("[via withheld]");
    expect(searched).not.toContain("run-1a2b");
    const got = await getText(clientB, b.id, id);
    expect(got).toContain(`[via ${a.id}]`);
    expect(got).toContain("[via withheld]");
    expect(got).not.toContain("run-1a2b");
  }, 120_000);

  test("r3 — a record-scoped pointer renders for another reader", async () => {
    const a = mkAgent(`agent-a-${randomUUID()}`);
    const b = mkAgent(`agent-b-${randomUUID()}`);
    const clientA = await clientFor(a);
    const clientB = await clientFor(b);
    const id = `row-${randomUUID()}`;
    const hostSource = { v: 1 as const, host: "cursor", kind: "launch", id: "launch-9z8y7x6w" };
    await clientA.memory.write("a record-scoped note about release trains", {
      id,
      hostSource,
      hostSourceScope: "record",
      visibility: "shared",
    });

    const searched = await searchText(clientB, b.id, "record-scoped note release trains");
    expect(searched).toContain(`[via ${a.id}]`);
    expect(searched).toContain("[via cursor/launch launch-9 (unverified)]");
    const got = await getText(clientB, b.id, id);
    expect(got).toContain(`[via ${a.id}]`);
    expect(got).toContain("[via cursor/launch launch-9 (unverified)]");
  }, 120_000);

  test("r4 — an unsourced own memory carries no citation", async () => {
    const a = mkAgent(`agent-a-${randomUUID()}`);
    const clientA = await clientFor(a);
    const id = `row-${randomUUID()}`;
    await clientA.memory.write("the cafeteria menu changed on tuesday", { id, visibility: "shared" });

    const searched = await searchText(clientA, a.id, "cafeteria menu changed tuesday", 1);
    expect(searched).not.toContain("[via");
    const got = await getText(clientA, a.id, id);
    expect(got).not.toContain("[via");
  }, 120_000);
});
