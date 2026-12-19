/**
 * restore-merge-agent-refusal-3452.test.ts — merge-mode `flair restore`
 * against a REAL Harper and the REAL built CLI (flair#3452).
 *
 * The archive holds two principals. The first principal's LIVE Agent row
 * carries a stored kind the server refuses (`surface`), so its Agent PUT is
 * answered 403 `surface_principal_dormant`. Each principal has one Soul and
 * one Memory row in the archive. Merge is the default mode.
 *
 * The command must not write the refused principal's Soul or Memory rows;
 * the other principal's rows are written. The first refusal still ends the
 * command with exit status 1.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`flair ${args[0]} ended by ${signal}: ${stdout}${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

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
async function seedAgent(id: string, kind: string): Promise<void> {
  await op({
    operation: "insert",
    table: "Agent",
    records: [{ id, name: id, type: "agent", role: "agent", status: "active", kind, publicKey: `pk-${id}`, createdAt: CREATED_AT }],
  });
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
  harper = await startHarper({ serverEnv: { TMPDIR: serverTempRoot } });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (serverTempRoot) rmSync(serverTempRoot, { recursive: true, force: true });
  if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("merge-mode restore skips a principal whose Agent write is refused (flair#3452)", () => {
  test("the refused principal gets no Soul or Memory row; the other principal's rows are written", async () => {
    const refused = "restore-refused-a";
    const other = "restore-other-b";
    await seedAgent(refused, "surface");
    await seedAgent(other, "agent");

    const archive = writeArchive("two-principals.json", {
      version: 1,
      createdAt: CREATED_AT,
      source: "flair-3452-test",
      agents: [
        { id: refused, name: refused, role: "agent", kind: "agent", publicKey: `pk-${refused}`, createdAt: CREATED_AT },
        { id: other, name: other, role: "agent", kind: "agent", publicKey: `pk-${other}`, createdAt: CREATED_AT },
      ],
      souls: [
        { id: `${refused}:identity`, agentId: refused, key: "identity", value: "refused identity", createdAt: CREATED_AT },
        { id: `${other}:identity`, agentId: other, key: "identity", value: "other identity", createdAt: CREATED_AT },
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
    expect(result.stderr).toContain(`Agent ${refused} (agent ${refused}): PUT failed (HTTP 403)`);

    const aSoul = await row("Soul", `${refused}:identity`);
    const aMem = await row("Memory", "m-refused-1");
    const bSoul = await row("Soul", `${other}:identity`);
    const bMem = await row("Memory", "m-other-1");
    // The refused principal's owned rows are absent.
    expect(aSoul?.id ?? null).toBeNull();
    expect(aMem?.id ?? null).toBeNull();
    // The other principal's rows are written.
    expect(bSoul?.id).toBe(`${other}:identity`);
    expect(bMem?.id).toBe("m-other-1");
    // The refused Agent's live row is untouched.
    expect((await row("Agent", refused))?.kind).toBe("surface");
  }, 120_000);
});
