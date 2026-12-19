/**
 * restore-merge-agent-refusal-3452.test.ts — `flair restore` against a REAL
 * Harper and the REAL built CLI (flair#3452).
 *
 * Merge mode: the archive holds two principals. The first principal's LIVE
 * Agent row carries a stored kind the server refuses (`surface`), so its Agent
 * PUT is answered 403 `surface_principal_dormant`. A second archive refuses its
 * Agent PUT with 400 because the archived id is 65 characters. A refused
 * principal's Soul and Memory rows must not be written; the other principal's
 * rows are written. The command exits 1 after verification.
 *
 * Replace mode: an Agent turns `surface` after the preflight reads and the
 * replace's deletes, inside the Agent PUT's own race window. Its PUT is
 * answered 403, and restore still attempts that principal's Soul and Memory
 * write-backs and verifications.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const CLI = join(process.cwd(), "dist", "cli.js");
const CREATED_AT = "2026-10-01T00:00:00.000Z";

let harper: HarperInstance;
let serverTempRoot = "";
let scratchRoot = "";
let pauseDir = "";
/** The Agent PUT's pause point after its stored-row read (resources/Agent.ts). */
const AGENT_PUT_PRE_PAUSE_POINT = "agent-put-pre";
/** resources/Agent.ts refuses an Agent id longer than 64 characters with 400. */
const LONG_ID = `refused-${"x".repeat(57)}`;

interface RunResult { code: number | null; stdout: string; stderr: string }

function assertOwnInstance(h: HarperInstance): void {
  for (const raw of [h.httpURL, h.opsURL]) {
    const u = new URL(raw);
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (!h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing to run: not an instance this test started");
}

function runCli(args: string[], home: string): Promise<RunResult> {
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1" } as Record<string, string>;
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env }), [CLI, ...args], { env, timeout: 90_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal !== null) reject(new Error(`flair ${args[0]} ended by ${signal}: ${stdout}${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/**
 * Start the CLI with the Agent PUT pause armed, run `compete` once the PUT is
 * paused after its first stored-row read, then release it.
 */
async function runCliWithLateRefusal(
  args: string[],
  home: string,
  compete: () => Promise<void>,
): Promise<{ result: RunResult; paused: boolean }> {
  const point = AGENT_PUT_PRE_PAUSE_POINT;
  for (const marker of ["claimed", "paused", "go", "released"]) {
    rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  }
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const result = runCli(args, home);
  const paused = await waitForFile(join(pauseDir, `paused.${point}`), 15_000);
  try {
    if (paused) await compete();
  } finally {
    writeFileSync(join(pauseDir, `go.${point}`), "");
  }
  return { result: await result, paused };
}

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ database: "flair", ...body }),
    signal: AbortSignal.timeout(15_000),
  });
  expect(res.status, `ops ${body.operation}`).toBe(200);
  return res.json();
}

const row = async (table: string, id: string): Promise<any> =>
  (await op({ operation: "search_by_id", table, ids: [id], get_attributes: ["*"] }))[0];

/** Write an Agent row directly, so a stored kind the REST resource refuses can land. */
async function seedAgent(id: string, kind: string, displayName?: string): Promise<void> {
  await op({
    operation: "insert",
    table: "Agent",
    records: [{ id, name: id, type: "agent", role: "agent", status: "active", kind, displayName, publicKey: `pk-${id}`, createdAt: CREATED_AT }],
  });
}

async function seedRow(table: string, record: Record<string, unknown>): Promise<void> {
  await op({ operation: "insert", table, records: [record] });
}

function writeArchive(name: string, archive: any): string {
  const output = join(scratchRoot, name);
  const text = `${JSON.stringify(archive, null, 2)}\n`;
  writeFileSync(output, text);
  writeFileSync(`${output}.sha256`, `${createHash("sha256").update(text).digest("hex")}  ${basename(output)}\n`);
  return output;
}

beforeAll(async () => {
  if (!existsSync(CLI)) {
    throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file; `bun run build` alone does not build the CLI");
  }
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  scratchRoot = mkdtempSync(join(homedir(), ".flair-3452-restore-"));
  serverTempRoot = mkdtempSync(join(homedir(), ".flair-server-tmp-3452-"));
  pauseDir = mkdtempSync(join(serverTempRoot, "pause-"));
  harper = await startHarper({
    serverEnv: {
      TMPDIR: serverTempRoot,
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: pauseDir,
    },
  });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (serverTempRoot) rmSync(serverTempRoot, { recursive: true, force: true });
  if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("merge-mode restore skips a principal whose Agent PUT is refused (flair#3452)", () => {
  test("403: the refused principal gets no Soul or Memory row; the other principal's rows are written", async () => {
    const refused = "restore-refused-a";
    const other = "restore-other-b";
    const otherDisplayName = "other-principal-display-name";
    await seedAgent(refused, "surface");
    await seedAgent(other, "agent");
    const refusedBefore = await row("Agent", refused);

    const archive = writeArchive("two-principals.json", {
      version: 1,
      createdAt: CREATED_AT,
      source: "flair-3452-test",
      agents: [
        { id: refused, name: refused, role: "agent", kind: "agent", publicKey: `pk-${refused}`, createdAt: CREATED_AT },
        { id: other, name: other, role: "agent", kind: "agent", displayName: otherDisplayName, publicKey: `pk-${other}`, createdAt: CREATED_AT },
      ],
      souls: [
        { id: `${refused}:identity`, agentId: refused, key: "identity", value: "refused identity" },
        { id: `${other}:identity`, agentId: other, key: "identity", value: "other identity" },
      ],
      memories: [
        { id: "m-refused-1", agentId: refused, content: "refused memory", durability: "persistent", createdAt: CREATED_AT },
        { id: "m-other-1", agentId: other, content: "other memory", durability: "persistent", createdAt: CREATED_AT },
      ],
    });
    const passFile = join(scratchRoot, "admin-pass");
    writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });

    const home = tempDir("flair-3452-real-home-");
    const result = await runCli(["restore", archive, "--url", harper.httpURL, "--admin-pass-file", passFile], home);

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toBe(`Error: Agent ${refused} (agent ${refused}): PUT failed (HTTP 403)\n`);
    expect(result.stdout).not.toContain("Restore complete");

    const aSoul = await row("Soul", `${refused}:identity`);
    const aMem = await row("Memory", "m-refused-1");
    const bSoul = await row("Soul", `${other}:identity`);
    const bMem = await row("Memory", "m-other-1");
    expect(aSoul?.id ?? null).toBeNull();
    expect(aMem?.id ?? null).toBeNull();
    expect(bSoul?.agentId).toBe(other);
    expect(bMem?.agentId).toBe(other);
    expect((await row("Agent", other))?.displayName).toBe(otherDisplayName);
    expect(await row("Agent", refused)).toEqual(refusedBefore);
  }, 120_000);

  test("400: an archived Agent id the server refuses leaves no Soul or Memory row for that principal", async () => {
    const refused = LONG_ID;
    const other = "restore-long-id-other";
    await seedAgent(other, "agent");

    const archive = writeArchive("long-agent-id.json", {
      version: 1,
      createdAt: CREATED_AT,
      source: "flair-3452-test",
      agents: [
        { id: refused, name: "long", role: "agent", kind: "agent", publicKey: "pk-long", createdAt: CREATED_AT },
        { id: other, name: other, role: "agent", kind: "agent", publicKey: `pk-${other}`, createdAt: CREATED_AT },
      ],
      souls: [
        { id: `${refused}:identity`, agentId: refused, key: "identity", value: "long identity" },
        { id: `${other}:identity`, agentId: other, key: "identity", value: "other identity" },
      ],
      memories: [
        { id: "m-long-refused", agentId: refused, content: "long memory", durability: "persistent", createdAt: CREATED_AT },
        { id: "m-long-other", agentId: other, content: "other memory", durability: "persistent", createdAt: CREATED_AT },
      ],
    });
    const passFile = join(scratchRoot, "admin-pass-long");
    writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });

    const home = tempDir("flair-3452-long-home-");
    const result = await runCli(["restore", archive, "--url", harper.httpURL, "--admin-pass-file", passFile], home);

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toBe(`Error: Agent ${refused} (agent ${refused}): PUT failed (HTTP 400)\nError: Agent ${refused} (agent ${refused}): GET failed (HTTP 404): verification failed\n`);
    expect(result.stdout).not.toContain("Restore complete");

    expect((await row("Soul", `${refused}:identity`))?.id ?? null).toBeNull();
    expect((await row("Memory", "m-long-refused"))?.id ?? null).toBeNull();
    expect((await row("Soul", `${other}:identity`))?.agentId).toBe(other);
    expect((await row("Memory", "m-long-other"))?.agentId).toBe(other);
  }, 120_000);

  test("replace: a late 403 still attempts the refused principal's Soul and Memory write-backs", async () => {
    const refused = "restore-late-refused";
    const other = "restore-late-other";
    await seedAgent(refused, "agent");
    await seedAgent(other, "agent");
    await seedRow("Soul", { id: `${refused}:identity`, agentId: refused, key: "identity", value: "live identity", createdAt: CREATED_AT });
    await seedRow("Memory", { id: "m-late-refused", agentId: refused, content: "live memory", durability: "persistent", createdAt: CREATED_AT });

    const archive = writeArchive("late-refusal.json", {
      version: 1,
      createdAt: CREATED_AT,
      source: "flair-3452-test",
      agents: [
        { id: refused, name: refused, role: "agent", kind: "agent", publicKey: `pk-${refused}`, createdAt: CREATED_AT },
        { id: other, name: other, role: "agent", kind: "agent", publicKey: `pk-${other}`, createdAt: CREATED_AT },
      ],
      souls: [
        { id: `${refused}:identity`, agentId: refused, key: "identity", value: "archived identity" },
        { id: `${other}:identity`, agentId: other, key: "identity", value: "other identity" },
      ],
      memories: [
        { id: "m-late-refused", agentId: refused, content: "archived memory", durability: "persistent", createdAt: CREATED_AT },
        { id: "m-late-other", agentId: other, content: "other memory", durability: "persistent", createdAt: CREATED_AT },
      ],
    });
    const passFile = join(scratchRoot, "admin-pass-late");
    writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });

    const home = tempDir("flair-3452-late-home-");
    const { result, paused } = await runCliWithLateRefusal(
      ["restore", archive, "--replace", "--url", harper.httpURL, "--admin-pass-file", passFile],
      home,
      async () => {
        await op({ operation: "update", table: "Agent", records: [{ id: refused, kind: "surface" }] });
      },
    );

    expect(paused, `the CLI's Agent PUT never reached its pause: ${result.stdout}${result.stderr}`).toBe(true);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toBe(`Error: Agent ${refused} (agent ${refused}): PUT failed (HTTP 403)\n`);
    expect((await row("Soul", `${refused}:identity`))?.value).toBe("archived identity");
    expect((await row("Memory", "m-late-refused"))?.content).toBe("archived memory");
  }, 180_000);
});
