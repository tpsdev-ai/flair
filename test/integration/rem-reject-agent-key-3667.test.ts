/**
 * rem-reject-agent-key-3667.test.ts — flair#3667, real Harper: `flair rem reject`
 * with an agent's key in ~/.flair/keys, alone or beside FLAIR_AGENT_ID, FLAIR_ADMIN_PASS,
 * an admin-pass file or a FLAIR_KEY_DIR that holds another key under the agent's name.
 * In Harper's audit log a write that this non-admin agent signed has the user `flair-agent`.
 *
 * Build prerequisite: dist/ (`bun run build && bun run build:cli`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime.js";

const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const sfx = randomUUID().slice(0, 8);
const agent = `agent-b-${sfx}`;
const seed = (keys: nacl.SignKeyPair) => Buffer.from(keys.secretKey.slice(0, 32));
const [keys, unregistered] = [nacl.sign.keyPair(), nacl.sign.keyPair()];

let harper: HarperInstance;
let root = "";

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}` },
    body: JSON.stringify({ database: "flair", ...body }), signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** Reject a new candidate of `agent` on a host whose `~/.flair` holds `files`. */
async function reject(files: Record<string, string | Buffer>, env: Record<string, string> = {}, args: string[] = []) {
  const id = `cand-${randomUUID()}`;
  await op({ operation: "insert", table: "MemoryCandidate", records: [{ id, agentId: agent, claim: "a claim", generatedAt: "2026-01-01T00:00:00.000Z", status: "pending" }] });
  const home = mkdtempSync(join(root, "home-"));
  mkdirSync(join(home, ".flair", "keys"), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(home, ".flair", name), content, { mode: 0o600 });
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, NO_COLOR: "1", FLAIR_URL: harper.httpURL, FLAIR_OPS_PORT: new URL(harper.opsURL).port, ...env };
  const { status, stdout, stderr } = spawnSync(nodeBin({ env: childEnv, cwd: home }), [join(process.cwd(), "dist", "cli.js"), "rem", "reject", id, "--reason", "too narrow", ...args], { cwd: home, env: childEnv, encoding: "utf8", timeout: 30_000 });
  const [row] = await op({ operation: "search_by_id", table: "MemoryCandidate", ids: [id], get_attributes: ["status", "reviewerId"] });
  const log = (await op({ operation: "read_audit_log", table: "MemoryCandidate", search_type: "hash_value", search_values: [id] }))[id];
  return { status, stdout, stderr, stored: [row.status, row.reviewerId ?? null], writers: log.map((entry: any) => entry.user_name) };
}

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  ensureCliBuild();
  root = mkdtempSync(join(tmpdir(), "flair-3667-"));
  harper = await startHarper();
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    if (url.hostname !== "127.0.0.1" || PROTECTED_PORTS.has(url.port)) throw new Error(`refusing ${url.href}: not this file's own Harper`);
  }
  await op({ operation: "insert", table: "Agent", records: [{ id: agent, name: agent, kind: "agent", role: "agent", status: "active", publicKey: Buffer.from(keys.publicKey).toString("base64"), createdAt: "2026-01-01T00:00:00.000Z" }] });
}, HARPER_START_BUDGET_MS + 120_000);

afterAll(async () => {
  const dataDir = harper?.installDir;
  if (harper) await stopHarper(harper);
  for (const dir of [dataDir, root]) if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}, HARPER_STOP_BUDGET_MS);

describe("flair rem reject", () => {
  const key = { [`keys/${agent}.key`]: seed(keys) };
  const password = () => harper.admin.password;
  /** A folder with another key under the agent's name. */
  const otherKeyDir = () => {
    const dir = mkdtempSync(join(root, "other-keys-"));
    writeFileSync(join(dir, `${agent}.key`), seed(unregistered), { mode: 0o600 });
    return dir;
  };

  for (const [name, files, env, reviewer, writer = reviewer] of [
    ["only the agent's key", () => key, () => ({}), agent],
    ["the agent's key after one that is not registered", () => ({ ...key, [`keys/agent-a-${sfx}.key`]: seed(unregistered) }), () => ({}), agent],
    ["the agent's key, and another one under its name in FLAIR_KEY_DIR", () => key, () => ({ FLAIR_KEY_DIR: otherKeyDir() }), agent],
    ["the same two keys, and a FLAIR_ADMIN_PASS that the command refuses to send", () => key, () => ({ FLAIR_KEY_DIR: otherKeyDir(), FLAIR_ADMIN_PASS: password(), FLAIR_OPS_PORT: new URL(harper.httpURL).port }), agent],
    ["the key and FLAIR_AGENT_ID", () => key, () => ({ FLAIR_AGENT_ID: agent }), agent],
    ["the key and FLAIR_ADMIN_PASS", () => key, () => ({ FLAIR_ADMIN_PASS: password() }), "admin"],
    ["the key and an admin-pass file", () => ({ ...key, "admin-pass": password() }), () => ({}), "admin"],
    ["only an admin-pass file", () => ({ "admin-pass": password() }), () => ({}), "admin"],
    ["the key, FLAIR_AGENT_ID, FLAIR_ADMIN_PASS and an admin-pass file with another password", () => ({ ...key, "admin-pass": "another" }), () => ({ FLAIR_AGENT_ID: agent, FLAIR_ADMIN_PASS: password() }), agent, "admin"],
    ["FLAIR_AGENT_ID and only an admin-pass file", () => ({ "admin-pass": password() }), () => ({ FLAIR_AGENT_ID: agent }), agent, "admin"],
  ] as [string, () => Record<string, string | Buffer>, () => Record<string, string>, string, string?][]) {
    test(`with ${name}: exit 0, the reviewer is ${reviewer === agent ? "the agent" : "admin"}, and Harper logs the write as ${writer === agent ? "an agent's" : "the administrator's"}`, async () => {
      const run = await reject(files(), env());
      expect(run.status, run.stderr).toBe(0);
      expect(run.stored).toEqual(["rejected", reviewer]);
      expect(run.writers).toEqual([harper.admin.username, writer === agent ? "flair-agent" : harper.admin.username]);
      expect(run.stdout).toMatch(/^✅ Candidate \S+ rejected\n/);
      expect(run.stderr.includes("refusing to send the admin credential")).toBe(name.endsWith("refuses to send"));
    }, 60_000);
  }

  test("with another key under the agent's name, or none: exit 1 with what to provide, and the candidate stays pending", async () => {
    for (const files of [{ [`keys/${agent}.key`]: seed(unregistered) }, {}]) {
      const run = await reject(files);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain("HTTP 403: no credentials sent. Set FLAIR_ADMIN_PASS, or run `flair init`");
      expect(run.stored).toEqual(["pending", null]);
    }
  }, 60_000);
});
