/**
 * A counted Credential collection read (`GET /Credential/?limit(1)` with
 * `Prefer: count=estimated`) answers as a count page: Harper's REST handler
 * sees an array carrying `recordCount`, emits Content-Range and
 * Preference-Applied, and every row is sanitized. A plain collection read
 * answers with sanitized rows and no count headers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { assertOwnInstance } from "../helpers/own-harper-instance";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

const sfx = Date.now().toString(36);
const AGENT = mkAgent(`ccq-page-agent-${sfx}`);
const TOKEN_HASH = `token-hash-${sfx}`;
const ROW_A = `ccq-page-a-${sfx}`;
const ROW_B = `ccq-page-b-${sfx}`;

let harper: HarperInstance;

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

async function signedGet(agent: TestAgent, path: string, headers: Record<string, string> = {}) {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agent.id}:${ts}:${nonce}:GET:${path}`), agent.secretKey);
  const res = await fetch(`${harper.httpURL}${path}`, {
    headers: { Authorization: `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`, ...headers },
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
  await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);
  const now = new Date().toISOString();
  await ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: AGENT.id, name: AGENT.id, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: AGENT.publicKey, createdAt: now, updatedAt: now }],
  });
  await ops({
    operation: "insert", database: "flair", table: "Credential",
    records: [ROW_A, ROW_B].map((id) => ({
      id, principalId: AGENT.id, kind: "bearer-token", label: id, status: "active", tokenHash: TOKEN_HASH, createdAt: now, updatedAt: now,
    })),
  });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, 60_000);

describe("Credential collection reads with a requested count", () => {
  test("a counted read answers with Content-Range and Preference-Applied and sanitized rows", async () => {
    const res = await signedGet(AGENT, "/Credential/?limit(1)", { Prefer: "count=estimated" });
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get("content-range")).toMatch(/^items \d+-\d+\/(\d+|\*)$/);
    expect(res.headers.get("preference-applied")).toBe("count=estimated");
    const rows = JSON.parse(res.text);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(1);
    for (const row of rows) expect(row.tokenHash).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(TOKEN_HASH);
  }, 60_000);

  test("a plain read answers with sanitized rows and no count headers", async () => {
    const res = await signedGet(AGENT, "/Credential/");
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("preference-applied")).toBeNull();
    const rows = JSON.parse(res.text);
    expect(rows.map((row: any) => row.id).sort()).toEqual([ROW_A, ROW_B].sort());
    for (const row of rows) expect(row.tokenHash).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(TOKEN_HASH);
  }, 60_000);
});
