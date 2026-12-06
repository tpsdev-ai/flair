/**
 * A Credential collection read whose query Harper could not parse is refused
 * with 400 before Credential.search() runs (flair#2084). Credential.get()
 * passes the `credential-collection-search` pause point
 * (resources/txn-pause-point.ts) just before search(); with the point armed, a
 * refused read leaves no `paused` marker, and a parsed read reaches it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";

const FORBIDDEN_PORTS = new Set([9925, 9926]);
const POINT = "credential-collection-search";
const sfx = Date.now().toString(36);

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

const AGENT = mkAgent(`ccq-agent-${sfx}`);
const ADMIN = mkAgent(`ccq-admin-${sfx}`);

let pauseDir: string;
let harper: HarperInstance;

function assertOwnInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || FORBIDDEN_PORTS.has(port)) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} / ${h.opsURL} is not an instance this test started`);
  }
}

async function ops(op: Record<string, unknown>): Promise<void> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation} on ${op.table}: ${text.slice(0, 300)}`).toBe(200);
}

async function signedGet(agent: TestAgent, path: string): Promise<{ status: number; text: string }> {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:GET:${path}`), agent.secretKey);
  const res = await fetch(`${harper.httpURL}${path}`, {
    headers: { Authorization: `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}` },
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, text: await res.text() };
}

const marker = (kind: string) => join(pauseDir, `${kind}.${POINT}`);
function clearMarkers(): void {
  for (const kind of ["arm", "claimed", "paused", "go", "released"]) rmSync(marker(kind), { force: true });
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-ccq-pause-"));
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
  await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);
  const now = new Date().toISOString();
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [
      { id: AGENT.id, name: AGENT.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: AGENT.publicKey, createdAt: now, updatedAt: now },
      { id: ADMIN.id, name: ADMIN.id, kind: "agent", type: "agent", role: "admin", admin: true, status: "active", publicKey: ADMIN.publicKey, createdAt: now, updatedAt: now },
    ],
  });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, 60_000);

describe("Credential collection reads whose query does not parse", () => {
  test("are refused with 400 before search runs, for an agent and an admin agent", async () => {
    for (const agent of [AGENT, ADMIN]) {
      clearMarkers();
      writeFileSync(marker("arm"), "");
      const res = await signedGet(agent, "/Credential/?unknown(x)");
      expect(existsSync(marker("paused")), `${agent.id}'s read reached search`).toBe(false);
      expect(res.status, res.text).toBe(400);
      expect(JSON.parse(res.text).error).toBe("unsupported_query");
    }
    clearMarkers();
  }, 90_000);

  test("a parsed query reaches the point before search, and completes once released", async () => {
    clearMarkers();
    writeFileSync(marker("arm"), "");
    const pending = signedGet(AGENT, "/Credential/?status==active");
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(marker("paused")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(marker("paused")), "the parsed read reached the point").toBe(true);
    } finally {
      writeFileSync(marker("go"), "");
    }
    const res = await pending;
    expect(res.status, res.text).toBe(200);
    expect(readFileSync(marker("released"), "utf8")).toBe("go");
    clearMarkers();
  }, 60_000);
});
