// principal-promote-kind-3452.test.ts — flair#3452, against a REAL Harper.
//
// `flair principal promote` classifies the STORED Agent row before the ops
// update. Two rows sharing the same base fields pin the absent-versus-null
// distinction through the real reader and the real CLI: an omitted `kind` is
// eligible, an explicit null is refused `principal_policy_invalid` and the row
// is unchanged.
//
// Build prerequisite: dist/cli.js and dist/resources/*.js
// (`bun run build && bun run build:cli`).
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { ensureCliBuild } from "../helpers/build-cli-once";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline";
import { nodeBin } from "../helpers/node-runtime";
import { readStoredAgentRow } from "../../src/lib/agent-home.js";

const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const sfx = Date.now().toString(36);
const OMITTED = `p3452-omit-${sfx}`;
const NULL_KIND = `p3452-null-${sfx}`;
const SURFACE = `p3452-surface-${sfx}`;
const UNKNOWN = `p3452-unknown-${sfx}`;

let harper: HarperInstance;
let scratch: string;

function basicHeader(): string {
  return "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");
}

async function adminOp(op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader() },
    body: JSON.stringify({ database: "flair", ...op }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function rawRow(id: string): Promise<any> {
  const res = await adminOp({
    operation: "search_by_value", table: "Agent",
    search_attribute: "id", search_type: "equals", search_value: id,
  });
  const rows = await res.json() as any[];
  expect(Array.isArray(rows) && rows.length, `no Agent row for ${id}`).toBeTruthy();
  return rows[0];
}

const opsPort = () => Number(new URL(harper.opsURL).port);
const adminPass = () => harper.admin.password;

function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const env = {
      ...process.env,
      HOME: scratch,
      FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "",
      FLAIR_OPS_TARGET: "", FLAIR_ADMIN_PASS: "", NO_COLOR: "1",
    };
    const child = spawn(nodeBin({ env }), [CLI_PATH, ...args], {
      cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), 20_000, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

describe("flair#3452 — promote classifies the stored Agent kind before the update (real Harper)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-3452-promote-home-"));
    harper = await startHarper();

    const http = new URL(harper.httpURL);
    const ops = new URL(harper.opsURL);
    for (const u of [http, ops]) {
      const port = Number(u.port);
      if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
        throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
      }
    }
    if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
      throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
    }

    const now = new Date().toISOString();
    const base = { name: "agent-a", role: "agent", status: "active", defaultTrustTier: "unverified", createdAt: now, updatedAt: now };
    for (const [id, extra] of [[OMITTED, {}], [NULL_KIND, { kind: null }], [SURFACE, { kind: "surface" }], [UNKNOWN, { kind: "not-a-kind" }]] as const) {
      const res = await adminOp({
        operation: "insert", table: "Agent",
        records: [{ id, ...base, publicKey: `pk-${id}`, ...extra }],
      });
      expect(res.status, `insert ${id}: ${await res.text()}`).toBe(200);
    }
  }, 240_000);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }, 30_000);

  test("the reader keeps an omitted kind absent and an explicit null present", async () => {
    const omitted = await readStoredAgentRow({ opsUrl: harper.opsURL, authHeader: basicHeader(), id: OMITTED });
    expect(omitted.state).toBe("found");
    if (omitted.state !== "found") return;
    expect("kind" in omitted.row, "an omitted kind was materialised").toBe(false);
    expect(omitted.row.kind).toBeUndefined();
    expect(omitted.kindRefusal).toBeNull();

    const nullKind = await readStoredAgentRow({ opsUrl: harper.opsURL, authHeader: basicHeader(), id: NULL_KIND });
    expect(nullKind.state).toBe("found");
    if (nullKind.state !== "found") return;
    expect("kind" in nullKind.row, "an explicit null kind was dropped").toBe(true);
    expect(nullKind.row.kind).toBeNull();
    expect(nullKind.kindRefusal).toBe("principal_policy_invalid");
  }, 30_000);

  test("promote on the omitted-kind row succeeds and persists the new tier", async () => {
    const r = await runCli(["principal", "promote", OMITTED, "endorsed", "--ops-port", String(opsPort()), "--admin-pass", adminPass(), "--admin-user", harper.admin.username]);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect((await rawRow(OMITTED)).defaultTrustTier).toBe("endorsed");
  }, 60_000);

  test("promote on the null-kind row exits 1 principal_policy_invalid and leaves the row unchanged", async () => {
    const before = await rawRow(NULL_KIND);
    const r = await runCli(["principal", "promote", NULL_KIND, "endorsed", "--ops-port", String(opsPort()), "--admin-pass", adminPass(), "--admin-user", harper.admin.username]);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stderr).toContain("principal_policy_invalid");
    expect(await rawRow(NULL_KIND)).toEqual(before);
  }, 60_000);

  test("promote on a surface row exits 1 surface_principal_dormant and leaves the row unchanged", async () => {
    const before = await rawRow(SURFACE);
    const r = await runCli(["principal", "promote", SURFACE, "endorsed", "--ops-port", String(opsPort()), "--admin-pass", adminPass(), "--admin-user", harper.admin.username]);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stderr).toContain("surface_principal_dormant");
    expect(await rawRow(SURFACE)).toEqual(before);
  }, 60_000);

  test("promote on an unknown-kind row exits 1 principal_policy_invalid and leaves the row unchanged", async () => {
    const before = await rawRow(UNKNOWN);
    const r = await runCli(["principal", "promote", UNKNOWN, "endorsed", "--ops-port", String(opsPort()), "--admin-pass", adminPass(), "--admin-user", harper.admin.username]);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stderr).toContain("principal_policy_invalid");
    expect(await rawRow(UNKNOWN)).toEqual(before);
  }, 60_000);
});
