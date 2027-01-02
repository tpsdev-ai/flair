/**
 * restore-provider-retry-3695.test.ts — `flair restore` against a REAL Harper
 * and the REAL built CLI (issue #3695).
 *
 * The instance declares a short memory-write-lock provider bound and a
 * test-only provider delay above it, both under the fault-injection gate. The
 * delay matches only the archived row's text, so the first PUT is refused `503
 * memory_provider_timeout` with nothing written; restore repeats that PUT once,
 * the second embedding call is not delayed, and the row is stored with its
 * text. Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";

const CLI = join(process.cwd(), "dist", "cli.js");
const FETCH_LOG_PRELOAD = join(process.cwd(), "test", "helpers", "fetch-request-log-preload.ts");
const AGENT_ID = "agent-a";
const MEMORY_ID = "m-archived";
const RESTORED_TEXT = "restored after a provider stall";
const SEEDED_TEXT = "text the row was archived with";
const PROVIDER_BOUND_MS = 300;
const PROVIDER_DELAY_MS = 900;

const SERVER_ENV = {
  FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
  FLAIR_MEMORY_LOCK_PROVIDER_TIMEOUT_MS: String(PROVIDER_BOUND_MS),
  FLAIR_TEST_EMBED_PROVIDER_DELAY_MS: String(PROVIDER_DELAY_MS),
  FLAIR_TEST_EMBED_PROVIDER_DELAY_MATCH: RESTORED_TEXT,
};

let harper: HarperInstance;
let home = "";
let passDir = "";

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

const adminAuth = (): string => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ database: "flair", ...body }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ops ${String(body.operation)} returned ${res.status}: ${text}`);
  return JSON.parse(text);
}

/** The built CLI with a HOME of its own; `requests` are the endpoints it addressed. */
async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; requests: string[] }> {
  const log = join(tempDir("flair-3695-cli-"), "requests.log");
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", FLAIR_TEST_FETCH_LOG: log } as Record<string, string>;
  const [code, stdout, stderr] = await new Promise<[number | null, string, string]>((resolve, reject) => {
    const child = spawn(nodeBin({ env }), ["--import", pathToFileURL(FETCH_LOG_PRELOAD).href, CLI, ...args], { env, timeout: 120_000 });
    const [out, err] = ["", ""];
    const buffers = { out, err };
    child.stdout?.on("data", (chunk: Buffer) => { buffers.out += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { buffers.err += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (exit) => resolve([exit, buffers.out, buffers.err]));
  });
  const requests = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map(({ method, path }: Record<string, string>) => `${method} ${path}`) : [];
  return { code, stdout, stderr, requests };
}

/**
 * Load the embedding model before the restore, so the short provider bound is
 * not spent on a first-call model download or load. A POST without an id takes
 * no write lock, so its embedding waits for the model; with an id it would have
 * the short bound. The delay matches only RESTORED_TEXT. Returns the vector and
 * the model of the stored row.
 */
async function warmEmbeddingModel(): Promise<{ embedding: number[]; embeddingModel: string }> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`${harper.httpURL}/Memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({ agentId: "agent-warmup", content: `warm-up ${attempt}`, durability: "standard", createdAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(100_000),
    });
    if (!res.ok) throw new Error(`warm-up POST returned ${res.status}: ${await res.text()}`);
    const created = await res.json() as string | { id?: string };
    const id = typeof created === "string" ? created : created.id;
    if (!id) throw new Error(`warm-up POST answered without an id: ${JSON.stringify(created)}`);
    const [row] = await op({ operation: "search_by_id", table: "Memory", ids: [id], get_attributes: ["id", "embedding", "embeddingModel"] });
    if (Array.isArray(row?.embedding) && row.embedding.length > 0) return { embedding: row.embedding, embeddingModel: row.embeddingModel };
  }
  throw new Error("the embedding model did not load: three warm-up rows were stored without a vector");
}

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");
  harper = await startHarper({ serverEnv: { ...SERVER_ENV } });
  assertOwnInstance(harper);
  const warmed = await warmEmbeddingModel();
  home = mkdtempSync(join(tmpdir(), "flair-3695-home-"));
  // Both commands read the admin password from a file outside the test HOME.
  passDir = mkdtempSync(join(tmpdir(), "flair-3695-pass-"));
  writeFileSync(join(passDir, "admin-pass"), harper.admin.password, { mode: 0o600 });
  await op({ operation: "insert", table: "Agent", records: [{ id: AGENT_ID, name: AGENT_ID, role: "agent", kind: "agent", type: "agent", status: "active", admin: false, publicKey: randomBytes(32).toString("base64"), createdAt: "2026-09-01T00:00:00.000Z" }] });
  // The row has a vector from the start. Without one, the re-embedding job of the server's
  // start could give it one before the backup, or not.
  await op({ operation: "insert", table: "Memory", records: [{ ...warmed, id: MEMORY_ID, agentId: AGENT_ID, content: SEEDED_TEXT, durability: "persistent", createdAt: "2026-09-01T00:00:00.000Z", type: "note" }] });
}, HARPER_START_BUDGET_MS * 2);

afterAll(async () => {
  try {
    if (harper) await stopHarper(harper);
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
    if (passDir) rmSync(passDir, { recursive: true, force: true });
    if (harper?.installDir?.startsWith(tmpdir())) rmSync(harper.installDir, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS);

describe("flair#3695 — restore repeats a Memory write refused with memory_provider_timeout", () => {
  test("an archived row whose first embedding is delayed past the bound is written by a second PUT and stored with its text", async () => {
    const archivePath = join(tempDir("flair-3695-archive-"), "retry.json");
    const made = await runCli(["backup", "--url", harper.httpURL, "--ops-target", harper.opsURL, "--agents", AGENT_ID, "--output", archivePath, "--admin-pass-file", join(passDir, "admin-pass")]);
    expect(made.code, `${made.stdout}${made.stderr}`).toBe(0);
    // The delay matches only RESTORED_TEXT, so give the archived row that text:
    // the first call that carries it is the restore's PUT, not the seed.
    const archive = JSON.parse(readFileSync(archivePath, "utf8"));
    const archived = archive.memories.find((row: any) => row.id === MEMORY_ID);
    archived.content = RESTORED_TEXT;
    // Restore sends an admin PUT, and the server keeps the vector of such a PUT when its
    // text is not redacted. Then there is no provider call to delay.
    delete archived.embedding;
    delete archived.embeddingModel;
    if (typeof archived.contentHash === "string") archived.contentHash = createHash("sha256").update(RESTORED_TEXT, "utf8").digest("hex");
    const text = `${JSON.stringify(archive, null, 2)}\n`;
    writeFileSync(archivePath, text);
    writeFileSync(`${archivePath}.sha256`, `${createHash("sha256").update(text).digest("hex")}  retry.json\n`);
    // The row is only in the archive now, so only a successful write brings it back.
    await op({ operation: "delete", table: "Memory", ids: [MEMORY_ID] });

    const result = await runCli(["restore", archivePath, "--url", harper.httpURL, "--merge", "--admin-pass-file", join(passDir, "admin-pass")]);

    expect(result.code, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("Restore complete");
    expect(result.requests.filter((request) => request === `PUT /Memory/${MEMORY_ID}`).length).toBe(2);
    const [stored] = await op({ operation: "search_by_id", table: "Memory", ids: [MEMORY_ID], get_attributes: ["id", "content"] });
    expect(stored).toEqual({ id: MEMORY_ID, content: RESTORED_TEXT });
  }, 300_000);
});
