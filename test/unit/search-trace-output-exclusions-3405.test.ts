/**
 * flair#3405 slice 3 — a backup archive, an agent export and the migration
 * snapshot/export carry no trace path and no key bytes while tracing is on.
 * The trace files are written by the real writer into an isolated HOME; the
 * two CLI outputs come from the real CLI against recorded stand-in responses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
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
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";

const ROOT = join(import.meta.dirname, "..", "..");
const CLI_PATH = join(ROOT, "dist", "cli.js");
const EXPORT_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "export-fetch-1970.cjs")).href;
const BACKUP_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "backup-fetch-trace-3405.cjs")).href;
const AGENT = "agent-a";

let home: string;
let dataDir: string;
let key: Buffer;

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

function seedTraceWithRealWriter(): void {
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
  process.env.ROOTPATH = dataDir;
  process.env.FLAIR_SEARCH_TRACE = "1";
  _resetSearchTraceForTests();
  const session = startSearchTrace({
    path: "rest", agentId: AGENT, q: "trace-only query text", mode: "hybrid", filters: { limit: 5 },
  });
  expect(session).not.toBeNull();
  session!.record({ returned: ["memory-a"], abstained: false, guarded: false });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "flair-trace-out-3405-"));
  dataDir = join(home, ".flair", "data");
  seedTraceWithRealWriter();
  await _searchTraceFlushForTests();
  _resetSearchTraceForTests();
  delete process.env.ROOTPATH;
  delete process.env.FLAIR_SEARCH_TRACE;
  key = readFileSync(join(dataDir, SEARCH_TRACE_DIR, "hmac-key"));
  expect(key.length).toBe(32);
  ensureCliBuild();
}, 120_000);

afterAll(() => {
  _resetSearchTraceForTests();
  rmSync(home, { recursive: true, force: true });
});

/** The trace path, the key in base64 and in hex must be absent from an output. */
function expectNoTraceMaterial(text: string): void {
  expect(text).not.toContain(SEARCH_TRACE_DIR);
  expect(text).not.toContain(key.toString("base64"));
  expect(text).not.toContain(key.toString("hex"));
}

describe("flair#3405 — other outputs carry no trace material", () => {
  test("the backup archive carries no trace path or key bytes", async () => {
    const passFile = join(home, "admin-pass");
    writeFileSync(passFile, "test-pass", { mode: 0o600 });
    const output = join(home, "backup-trace.json");
    const res = await runCli([
      "backup", "--url", "https://backup.invalid", "--ops-target", "https://backup.invalid:9925",
      "--admin-pass-file", passFile, "--output", output,
    ], BACKUP_PRELOAD, { FLAIR_SEARCH_TRACE: "1" });
    expect(res.code).toBe(0);
    expect(readFileSync(join(home, "requests.log"), "utf8")).not.toBe("");
    expectNoTraceMaterial(readFileSync(output, "utf8"));
  }, 60_000);

  test("the agent export file carries no trace path or key bytes", async () => {
    const output = join(home, "export-trace.json");
    const res = await runCli([
      "export", AGENT, "--url", "https://example.test", "--admin-pass", "test-pass-3405",
      "--keys-dir", join(home, "keys"), "--output", output,
    ], EXPORT_PRELOAD, { FLAIR_SEARCH_TRACE: "1" });
    expect(res.code).toBe(0);
    expect(readFileSync(join(home, "requests.log"), "utf8")).not.toBe("");
    expectNoTraceMaterial(readFileSync(output, "utf8"));
  }, 60_000);

  test("the migration snapshot carries no trace path or key bytes", () => {
    const snapshotRoot = join(home, "migration-snapshots");
    const result = createMigrationSnapshot({
      migrationId: "m-3405", scope: "pointers+metadata", rowCounts: { Memory: 1 },
      fromVersion: "0.63.0", toVersion: "0.64.0", pointers: [{ id: "memory-a" }],
    }, { snapshotRoot, now: () => new Date("2026-12-15T00:00:00.000Z") });
    for (const name of readdirSync(result.dir)) {
      expectNoTraceMaterial(readFileSync(join(result.dir, name), "utf8"));
    }
  });

  test("the migration content export carries no trace path or key bytes", () => {
    const exportRoot = join(home, "migration-export");
    const result = createContentOnlyExport(
      { migrationId: "m-3405", table: "Memory", rows: [{ id: "memory-a", agentId: AGENT, content: "hello" }], fromVersion: "0.63.0" },
      { exportRoot, now: () => new Date("2026-12-15T00:00:00.000Z") },
    );
    expectNoTraceMaterial(readFileSync(result.path, "utf8"));
  });
});
