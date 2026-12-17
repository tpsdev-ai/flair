/**
 * flair#3405 — the CLI backup and export, run with local fixture responses, and
 * the migration snapshot and export helpers, run with the trace active in the
 * data directory, carry no trace path, no key bytes, no query text and no
 * transient key bytes.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { nodeBin } from "../helpers/node-runtime.js";
import { createMigrationSnapshot } from "../../resources/migrations/snapshot.ts";
import { createContentOnlyExport } from "../../resources/migrations/export.ts";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  SEARCH_TRACE_DEFAULT_MAX_BYTES,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_KEY_FILE,
  SEARCH_TRACE_MARKER,
  SEARCH_TRACE_MAX_BYTES_ENV,
  startSearchTrace,
} from "../../resources/search-trace";

const ROOT = join(import.meta.dirname, "..", "..");
const CLI_PATH = join(ROOT, "dist", "cli.js");
const EXPORT_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "export-fetch-1970.cjs")).href;
const BACKUP_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "backup-fetch-trace-3405.cjs")).href;
const AGENT = "agent-a";
/** Query text seeded through the real writer; it may exist only in the query file. */
const QUERY_SENTINEL = "trace-query-text-sentinel-3405-do-not-copy";
/** Synthetic bytes written beside the key in `beforeAll`; not a real key. */
const TEMP_KEY_BYTES = Buffer.from("3405-TEMP-KEY-SENTINEL-32BYTES!!", "utf8");

let home: string;
let dataDir: string;
let key: Buffer;
let seededQh: string;
const priorRootPath = process.env.ROOTPATH;
const priorTrace = process.env.FLAIR_SEARCH_TRACE;

interface RunResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], preload: string, env: Record<string, string>): Promise<RunResult> {
  const ambient = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_|MOCK_)/.test(name)),
  );
  const childEnv = {
    ...ambient,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    MOCK_PATH_LOG: join(home, "requests.log"),
    MOCK_AGENT_STATUS: "200",
    MOCK_AGENT_ID: AGENT,
    ...env,
  } as Record<string, string>;
  writeFileSync(childEnv.MOCK_PATH_LOG, "");
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env: childEnv }), ["--import", preload, CLI_PATH, ...args], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000, // literal for the spawn-budget gate
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Run the real writer once, so the query file holds the sentinel and the key
 * holds a value this suite can look for. The transient temp key is synthetic
 * and is written in `beforeAll`.
 */
async function seedTraceWithRealWriter(): Promise<void> {
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
  process.env.ROOTPATH = dataDir;
  process.env.FLAIR_SEARCH_TRACE = "1";
  _resetSearchTraceForTests();
  const session = startSearchTrace({
    path: "rest", agentId: AGENT, q: QUERY_SENTINEL, mode: "hybrid", filters: { limit: 5 },
  });
  expect(session).not.toBeNull();
  session!.record({ returned: ["memory-a"], abstained: false, guarded: false });
  await _searchTraceFlushForTests();
  _resetSearchTraceForTests();
}

/** The one seeded query entry, read back from the trace's own file. */
function seededQueryTexts(): string[] {
  const dir = join(dataDir, SEARCH_TRACE_DIR);
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".query.jsonl")) continue;
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (raw.trim() === "") continue;
      const entry = JSON.parse(raw);
      if (typeof entry.text === "string") out.push(entry.text);
    }
  }
  return out;
}

/** The one seeded ordinary line, read back from the trace's own line file. */
function seededLine(): any {
  const dir = join(dataDir, SEARCH_TRACE_DIR);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl") || name.endsWith(".query.jsonl")) continue;
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (raw.trim() === "") continue;
      const entry = JSON.parse(raw);
      if (entry.kind === undefined) return entry;
    }
  }
  throw new Error("the seeded trace holds no ordinary line");
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "flair-trace-out-3405-"));
  dataDir = join(home, ".flair", "data");
  // A known per-file cap for the seed, so an ambient cap does not decide whether the sentinel is written.
  const priorMaxBytes = process.env[SEARCH_TRACE_MAX_BYTES_ENV];
  process.env[SEARCH_TRACE_MAX_BYTES_ENV] = String(SEARCH_TRACE_DEFAULT_MAX_BYTES);
  try {
    await seedTraceWithRealWriter();
  } finally {
    if (priorMaxBytes === undefined) delete process.env[SEARCH_TRACE_MAX_BYTES_ENV];
    else process.env[SEARCH_TRACE_MAX_BYTES_ENV] = priorMaxBytes;
  }
  // The trace stays active for the migration cases: the environment that turns
  // it on is not cleared while they run.
  key = readFileSync(join(dataDir, SEARCH_TRACE_DIR, SEARCH_TRACE_KEY_FILE));
  expect(key.length).toBe(32);
  // The seeded trace really holds the sentinel query text.
  expect(seededQueryTexts()).toContain(QUERY_SENTINEL);
  writeFileSync(
    join(dataDir, SEARCH_TRACE_DIR, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.999999.tmp`),
    TEMP_KEY_BYTES,
    { mode: 0o600 },
  );
  // The synthetic transient file really holds these bytes.
  expect(
    readFileSync(join(dataDir, SEARCH_TRACE_DIR, `${SEARCH_TRACE_KEY_FILE}.${process.pid}.999999.tmp`)).equals(TEMP_KEY_BYTES),
  ).toBe(true);
  // The seeded ordinary line's keyed query hash, read back from the line file.
  seededQh = seededLine().qh;
  expect(seededQh).toMatch(/^[0-9a-f]{64}$/);
  ensureCliBuild();
}, 120_000);

afterAll(() => {
  _resetSearchTraceForTests();
  if (priorRootPath === undefined) delete process.env.ROOTPATH;
  else process.env.ROOTPATH = priorRootPath;
  if (priorTrace === undefined) delete process.env.FLAIR_SEARCH_TRACE;
  else process.env.FLAIR_SEARCH_TRACE = priorTrace;
  rmSync(home, { recursive: true, force: true });
});

/**
 * The trace directory name, the key in base64 and in hex, the seeded query
 * text and the transient key bytes must be absent from an output.
 */
function expectNoTraceMaterial(text: string): void {
  expect(text).not.toContain(SEARCH_TRACE_DIR);
  expect(text).not.toContain(key.toString("base64"));
  expect(text).not.toContain(key.toString("hex"));
  expect(text).not.toContain(QUERY_SENTINEL);
  expect(text).not.toContain(TEMP_KEY_BYTES.toString("utf8"));
  expect(text).not.toContain(TEMP_KEY_BYTES.toString("base64"));
  expect(text).not.toContain(TEMP_KEY_BYTES.toString("hex"));
}

/** Every file directly in a produced directory, read as text. */
function readDirFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    out[name] = readFileSync(join(dir, name), "utf8");
  }
  return out;
}

/** The seeded key, temp-key bytes and query text are absent from raw bytes. */
function expectNoRawKeyMaterial(buffer: Buffer): void {
  expect(buffer.indexOf(key)).toBe(-1);
  expect(buffer.indexOf(TEMP_KEY_BYTES)).toBe(-1);
  expect(buffer.indexOf(Buffer.from(QUERY_SENTINEL))).toBe(-1);
  expect(buffer.indexOf(Buffer.from(seededQh))).toBe(-1);
}

describe("flair#3405 — other outputs carry no trace material", () => {
  test("the backup archive carries no trace path, key bytes or query text, and holds the memory record and the agents and souls arrays", async () => {
    const passFile = join(home, "admin-pass");
    writeFileSync(passFile, "test-pass", { mode: 0o600 });
    const output = join(home, "backup-trace.json");
    const res = await runCli([
      "backup", "--url", "https://backup.invalid", "--ops-target", "https://backup.invalid:9925",
      "--admin-pass-file", passFile, "--output", output,
    ], BACKUP_PRELOAD, { FLAIR_SEARCH_TRACE: "1" });
    expect(res.code).toBe(0);
    expect(readFileSync(join(home, "requests.log"), "utf8")).not.toBe("");
    const text = readFileSync(output, "utf8");
    expect(text).toContain("memories");
    expect(text).toContain("memory-a");
    expectNoTraceMaterial(text);
    const archive = JSON.parse(text);
    expect(archive.memories.map((row: any) => row.id)).toContain("memory-a");
    expect(Array.isArray(archive.agents)).toBe(true);
    expect(Array.isArray(archive.souls)).toBe(true);
    // The digest sidecar describes the archive and carries no trace material.
    const sidecar = readFileSync(`${output}.sha256`, "utf8");
    expect(sidecar).not.toContain(QUERY_SENTINEL);
    expectNoTraceMaterial(sidecar);
    expectNoRawKeyMaterial(readFileSync(`${output}.sha256`));
    expectNoRawKeyMaterial(readFileSync(output));
  }, 60_000);

  test("the agent export file carries no trace path, key bytes or query text, and holds the agent", async () => {
    const output = join(home, "export-trace.json");
    const res = await runCli([
      "export", AGENT, "--url", "https://example.test", "--admin-pass", "test-pass-3405",
      "--keys-dir", join(home, "keys"), "--output", output,
    ], EXPORT_PRELOAD, { FLAIR_SEARCH_TRACE: "1" });
    expect(res.code).toBe(0);
    expect(readFileSync(join(home, "requests.log"), "utf8")).not.toBe("");
    const text = readFileSync(output, "utf8");
    expect(text).toContain(AGENT);
    expectNoTraceMaterial(text);
    const data = JSON.parse(text);
    expect(data.type).toBe("agent-export");
    expect(data.agent.id).toBe(AGENT);
    expectNoRawKeyMaterial(readFileSync(output));
  }, 60_000);

  test("the migration snapshot carries no trace material and holds the pointer rows", () => {
    const snapshotRoot = join(home, "migration-snapshots");
    const result = createMigrationSnapshot({
      migrationId: "m-3405", scope: "pointers+metadata", rowCounts: { Memory: 1 },
      fromVersion: "0.63.0", toVersion: "0.64.0", pointers: [{ id: "memory-a" }],
    }, { snapshotRoot, now: () => new Date("2026-12-15T00:00:00.000Z") });
    const files = readDirFiles(result.dir);
    expect(Object.keys(files)).toContain("manifest.json");
    expect(files["manifest.json"]).toContain("m-3405");
    expect(files["pointers.jsonl"]).toContain("memory-a");
    for (const text of Object.values(files)) expectNoTraceMaterial(text);
    const manifest = JSON.parse(files["manifest.json"]);
    expect(manifest.migrationId).toBe("m-3405");
    const pointers = files["pointers.jsonl"].trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(pointers.map((row) => row.id)).toEqual(["memory-a"]);
    for (const name of Object.keys(files)) expectNoRawKeyMaterial(readFileSync(join(result.dir, name)));
  });

  test("the migration content export carries no trace material in any file, manifest included", () => {
    const exportRoot = join(home, "migration-export");
    const result = createContentOnlyExport(
      { migrationId: "m-3405", table: "Memory", rows: [{ id: "memory-a", agentId: AGENT, content: "hello" }], fromVersion: "0.63.0" },
      { exportRoot, now: () => new Date("2026-12-15T00:00:00.000Z") },
    );
    const files = readDirFiles(result.dir);
    expect(Object.keys(files).sort()).toEqual(["Memory.jsonl", "manifest.json"]);
    expect(files["Memory.jsonl"]).toContain("memory-a");
    expect(files["manifest.json"]).toContain("m-3405");
    for (const text of Object.values(files)) expectNoTraceMaterial(text);
    const manifest = JSON.parse(files["manifest.json"]);
    expect(manifest.migrationId).toBe("m-3405");
    expect(manifest.table).toBe("Memory");
    const rows = files["Memory.jsonl"].trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(rows.map((row) => row.id)).toEqual(["memory-a"]);
    for (const name of Object.keys(files)) expectNoRawKeyMaterial(readFileSync(join(result.dir, name)));
  });
});
