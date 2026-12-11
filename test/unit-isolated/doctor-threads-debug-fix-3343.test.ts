/**
 * doctor-threads-debug-fix-3343.test.ts — the built CLI's `flair doctor --fix`
 * path through the thread-debugger check (flair#3343).
 *
 * `flair doctor --fix` must call runThreadsDebugFix on the instance's saved
 * `<dataDir>/harper-config.yaml`, rewriting a direct-child `debug: true` to
 * `false`. These cases run the BUILT CLI as a child process against an isolated
 * HOME whose data directory carries `threads:\n  debug: true\n`, and assert
 * the file was rewritten, the fix line printed, and one fix counted. The
 * `--dry-run` counterpart must leave the file byte-identical.
 *
 * The child runs with stdin not a TTY, so the doctor's y/N consent auto-answers
 * yes (confirmFix returns true when !process.stdin.isTTY).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCliBuild, spawnCli } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";

const CHILD_DEADLINE_MS = 20_000;
// A fixed port assumed unused, so doctor finds no running Flair there; the test
// does not check that nothing listens on it.
const DEAD_PORT = "59993";

let home: string;
let dataDir: string;
let configFile: string;
const BEFORE = "threads:\n  debug: true\n";

function runDoctor(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)),
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
  });
  return new Promise((resolvePromise, reject) => {
    const startedAt = Date.now();
    const child = spawnCli(args, {
      cwd: home,
      env,
      timeout: 20_000, // literal for the spawn-budget gate
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, {
          status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr,
        })));
        return;
      }
      resolvePromise({ stdout, stderr, code });
    });
  });
}

beforeAll(() => {
  ensureCliBuild();
  home = mkdtempSync(join(tmpdir(), "flair-3343-doctor-fix-"));
  dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true });
  configFile = join(dataDir, "harper-config.yaml");
  writeFileSync(configFile, BEFORE, "utf-8");
}, 120_000);

afterAll(() => {
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("flair doctor --fix through the thread-debugger check", () => {
  test("rewrites the file, prints the fix, and counts one fix", async () => {
    const r = await runDoctor(["doctor", "--fix", "--port", DEAD_PORT]);
    expect(readFileSync(configFile, "utf-8")).toBe("threads:\n  debug: false\n");
    expect(r.stdout).toContain("Set threads.debug to false");
    expect(r.stdout).toContain("thread debugger: pass");
    expect(r.stdout).toContain("1 fixed");
  }, 60_000);

  test("--dry-run leaves the file byte-identical", async () => {
    writeFileSync(configFile, BEFORE, "utf-8");
    const before = readFileSync(configFile, "utf-8");
    const r = await runDoctor(["doctor", "--fix", "--dry-run", "--port", DEAD_PORT]);
    expect(readFileSync(configFile, "utf-8")).toBe(before);
    expect(r.stdout).toContain("thread debugger: fail");
  }, 60_000);

  test("refuses a top-level threads_debug: true with the manual remedy and credits no fix", async () => {
    const config = "threads:\n  count: 1\n  debug: false\nthreads_debug: true\n";
    writeFileSync(configFile, config, "utf-8");
    const before = readFileSync(configFile, "utf-8");
    const r = await runDoctor(["doctor", "--fix", "--port", DEAD_PORT]);
    expect(readFileSync(configFile, "utf-8")).toBe(before);
    expect(r.stdout).toContain("threads_debug");
    expect(r.stdout).toContain("which Harper reads as threads.debug");
    expect(r.stdout).toContain("edit the file to remove it");
    expect(r.stdout).not.toContain("Set threads.debug to false");
    expect(r.stdout).not.toContain("1 fixed");
    expect(r.stdout).toContain("0 fixed");
  }, 60_000);
});
