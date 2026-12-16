// flair#3299 item 5 — a Memory PATCH to a fresh id whose body is not a JSON
// object answers 400 `body_must_be_object` and creates no row at that id. A
// control object body still creates the row.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  startHarper,
  stopHarper,
  type HarperInstance,
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
} from "../helpers/harper-lifecycle";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

const ADMIN = mkAgent("tpatch-3299-admin");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

let harper: HarperInstance;
const basic = () => "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");

/** Refuse to run unless both URLs are 127.0.0.1 on an unprotected port, the instance is not marked external and has a process id, and its install dir path starts with the temp dir path (a string-prefix check). */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: external, no process id, or install dir path outside the temp dir prefix");
}

async function opsCall(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  expect(res.status, `${String(op.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** The stored row, read by primary key through the operations API. */
async function stored(id: string): Promise<Record<string, any> | null> {
  const rows = await opsCall({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function patch(id: string, body: unknown): Promise<{ status: number; text: string }> {
  const path = `/Memory/${id}`;
  const res = await fetch(`${harper.httpURL}${path}`, {
    method: "PATCH",
    headers: { Authorization: ed25519Header(ADMIN, "PATCH", path), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

beforeAll(async () => {
  harper = await startHarper();
  assertOwnInstance(harper);
  const createdAt = new Date().toISOString();
  await opsCall({ operation: "insert", database: "flair", table: "Agent", records: [{ id: ADMIN.id, name: ADMIN.id, role: "admin", publicKey: ADMIN.publicKey, createdAt }] });
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("flair#3299: a Memory PATCH with a non-object body", () => {
  const bodies: Array<[string, unknown]> = [
    ["an empty array", []],
    ["a one-record array", [{ content: "x" }]],
    ["a string", "x"],
    ["a number", 42],
    ["null", null],
  ];

  for (const [label, body] of bodies) {
    test(`${label} answers 400 body_must_be_object and creates no row at a fresh id`, async () => {
      const id = `tpatch-3299-${randomUUID()}`;
      const res = await patch(id, body);
      expect(res.status, `${label}: ${res.text}`).toBe(400);
      expect(JSON.parse(res.text).error, `${label}: ${res.text}`).toBe("body_must_be_object");
      expect(await stored(id), `${label}: no row`).toBeNull();
    }, 60_000);
  }

  test("a control object body still creates the row", async () => {
    const id = `tpatch-3299-${randomUUID()}`;
    const res = await patch(id, { agentId: ADMIN.id, content: "control body" });
    expect(res.status, res.text).toBeLessThan(300);
    expect((await stored(id))?.content, "control body row").toBe("control body");
  }, 60_000);
});
