/**
 * restore-archive-attribute-delete-3435.test.ts — `flair restore --replace`
 * against a REAL Harper and the REAL built CLI (flair#3435 item 1).
 *
 * Archive admission refuses a Memory row whose id addresses a declared Memory
 * attribute, including an encoded dot (`m-3%2Emeta`). The archive's LAST Memory
 * row carries the bad id. The case asserts the invalid-row diagnostic on
 * stderr, that no DELETE or PUT reached the server through the recording
 * proxy, and that the two seeded rows are unchanged.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const CLI = join(process.cwd(), "dist", "cli.js");
const CREATED_AT = "2026-10-01T00:00:00.000Z";

let harper: HarperInstance;
let serverTempRoot = "";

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

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...extraEnv } as Record<string, string>;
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

async function seedAgent(agent: string): Promise<void> {
  await op({
    operation: "upsert",
    table: "Agent",
    records: [{ id: agent, name: agent, role: "agent", publicKey: "test-public-key", createdAt: CREATED_AT }],
  });
}

async function seedMemory(id: string, agent: string): Promise<void> {
  await op({
    operation: "upsert",
    table: "Memory",
    records: [{ id, agentId: agent, content: `stored ${id}`, durability: "persistent", createdAt: CREATED_AT }],
  });
}

async function backup(home: string, name: string, agent: string): Promise<string> {
  const output = join(tempDir("flair-3435-real-archive-"), name);
  const passFile = join(tempDir("flair-3435-real-secrets-"), "admin-pass");
  writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });
  const result = await runCli([
    "backup", "--url", harper.httpURL, "--ops-target", harper.opsURL, "--admin-pass-file", passFile,
    "--agents", agent, "--output", output,
  ], home);
  expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
  return output;
}

function rewriteArchive(archivePath: string, mutate: (archive: any) => void): void {
  const archive = JSON.parse(readFileSync(archivePath, "utf8"));
  mutate(archive);
  const text = `${JSON.stringify(archive, null, 2)}\n`;
  writeFileSync(archivePath, text);
  writeFileSync(`${archivePath}.sha256`, `${createHash("sha256").update(text).digest("hex")}  ${basename(archivePath)}\n`);
}

/** Forward every CLI request to the real instance, recording its method. */
async function recordingProxy(): Promise<{ url: string; methods: string[]; close: () => Promise<void> }> {
  const methods: string[] = [];
  const server: Server = createServer(async (req, res) => {
    methods.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = { ...req.headers } as Record<string, string | undefined>;
    delete headers.host;
    const upstream = await fetch(harper.httpURL + (req.url ?? "/"), {
      method: req.method,
      headers: headers as Record<string, string>,
      body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    res.statusCode = upstream.status;
    upstream.headers.forEach((value, key) => {
      if (key === "content-encoding" || key === "content-length") return;
      res.setHeader(key, value);
    });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no proxy port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    methods,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

beforeAll(async () => {
  if (!existsSync(CLI)) {
    throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file; `bun run build` alone does not build the CLI");
  }
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  serverTempRoot = mkdtempSync(join(homedir(), ".flair-server-tmp-3435-"));
  harper = await startHarper({ serverEnv: { TMPDIR: serverTempRoot } });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (serverTempRoot) rmSync(serverTempRoot, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair restore --replace refuses an encoded attribute id before any delete (flair#3435)", () => {
  test("a bad LAST Memory row refuses the archive, sends no DELETE or PUT, and leaves rows unchanged", async () => {
    const home = tempDir("flair-3435-real-home-");
    const agent = "restore-attr-agent";

    await seedAgent(agent);
    await seedMemory("m-1", agent);
    await seedMemory("m-2", agent);
    const archive = await backup(home, "attribute-id.json", agent);
    rewriteArchive(archive, (parsed) => {
      parsed.memories.push({
        id: "m-3%2Emeta", agentId: agent, content: "late bad row", durability: "persistent", createdAt: CREATED_AT,
      });
    });
    const before1 = await row("Memory", "m-1");
    const before2 = await row("Memory", "m-2");
    expect(before1?.id).toBe("m-1");
    expect(before2?.id).toBe("m-2");
    const archived = JSON.parse(readFileSync(archive, "utf8")) as { memories: Array<{ id: string }> };
    const archivedIds = archived.memories.map((memory) => memory.id);
    expect(archivedIds).toContain("m-1");
    expect(archivedIds).toContain("m-2");

    const proxy = await recordingProxy();
    let restored: RunResult;
    try {
      restored = await runCli(["restore", archive, "--replace", "--url", proxy.url], home, { FLAIR_ADMIN_PASS: harper.admin.password });
    } finally {
      await proxy.close();
    }

    expect(restored.code, `${restored.stdout}${restored.stderr}`).toBe(1);
    expect(restored.stderr).toContain("invalid-row");
    expect(restored.stderr).toContain("declared Memory attribute");
    expect(restored.stdout).not.toContain("Deleting existing data");
    expect(restored.stdout).not.toContain("Restore complete");
    expect(proxy.methods.filter((call) => /^(DELETE|PUT) /.test(call))).toEqual([]);
    expect(await row("Memory", "m-1")).toEqual(before1);
    expect(await row("Memory", "m-2")).toEqual(before2);
  }, 300_000);
});
