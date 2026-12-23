/**
 * flair#1970: the built export CLI refuses failed reads before writing a file.
 * A preload replaces fetch inside the child, so the test exercises the
 * command boundary without requiring a loopback socket.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";
import { exportFileMode } from "../../src/commands/export.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const PRELOAD = join(import.meta.dirname ?? __dirname, "..", "fixtures", "export-fetch-1970.cjs");
const AGENT = "agent-one-2";
// https, so the guard sends the --admin-pass credential to it (its ops endpoint derives to the same host) (flair#3232).
const URL = "https://example.test";

interface CliResult { stdout: string; stderr: string; code: number | null; paths: string[] }
function runCli(args: string[], env: Record<string, string>, cwd: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const logPath = join(cwd, "requests.log");
    writeFileSync(logPath, "");
    const startedAt = Date.now();
    const childEnv = { ...process.env, HOME: cwd, FLAIR_AGENT_ID: "", MOCK_PATH_LOG: logPath, MOCK_AGENT_ID: AGENT, ...env };
    const child = spawn(nodeBin({ env: childEnv, cwd }), ["--import", pathToFileURL(PRELOAD).href, CLI_PATH, ...args], {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000, // literal for the spawn-budget gate
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
        return;
      }
      const paths = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      resolve({ stdout, stderr, code, paths });
    });
  });
}

describe("flair export: failed reads never create a complete-looking file (#1970)", () => {
  let scratch: string;
  beforeAll(() => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-export-1970-home-"));
  }, 120_000);
  afterAll(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

  test("POSIX mode output reads a 0640 file", () => {
    const output = join(scratch, "mode-640.json");
    writeFileSync(output, "{}", { mode: 0o640 });
    chmodSync(output, 0o640);
    expect(exportFileMode(output, "linux")).toBe("640");
  });

  test("Windows mode output states that mode bits are not enforced", () => {
    expect(exportFileMode(join(scratch, "absent.json"), "win32")).toBe("mode bits are not enforced on Windows");
  });

  test("a 5xx Agent read reports the failure and writes no file", async () => {
    const output = join(scratch, "failed-agent-500.json");
    const { stdout, stderr, code, paths } = await runCli(
      ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "500" }, scratch,
    );
    expect(code).not.toBe(0);
    expect(stdout + stderr).not.toContain("not found");
    expect(stderr).toContain("could not read agent");
    expect(stderr).toContain("Check instance access and retry");
    expect(paths).toEqual([`/Agent/${encodeURIComponent(AGENT)}`]);
    expect(existsSync(output)).toBe(false);
  }, 25_000);

  test("a 404 Agent read says not found and writes no file", async () => {
    const output = join(scratch, "failed-agent-404.json");
    const { stderr, code, paths } = await runCli(
      ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "404" }, scratch,
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("not found");
    expect(paths).toEqual([`/Agent/${encodeURIComponent(AGENT)}`]);
    expect(existsSync(output)).toBe(false);
  }, 25_000);

  test("a 200 null Agent body reports an unreadable record and writes no file", async () => {
    const output = join(scratch, "empty-agent.json");
    const { stderr, code, paths } = await runCli(
      ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "200", MOCK_EMPTY_AGENT: "1" }, scratch,
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("could not read agent");
    expect(paths).toEqual([`/Agent/${encodeURIComponent(AGENT)}`]);
    expect(existsSync(output)).toBe(false);
  }, 25_000);

  test("a 200 id-only Agent body reports an incomplete record and writes no file", async () => {
    const output = join(scratch, "id-only-agent.json");
    const { stderr, code, paths } = await runCli(
      ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "200", MOCK_ID_ONLY_AGENT: "1" }, scratch,
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("could not read agent");
    expect(stderr).toContain("complete requested agent");
    expect(paths).toEqual([`/Agent/${encodeURIComponent(AGENT)}`]);
    expect(existsSync(output)).toBe(false);
  }, 25_000);

  test("successful reads write a complete export", async () => {
    const output = join(scratch, "complete.json");
    const { code, paths } = await runCli(
      ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "200" }, scratch,
    );
    expect(code).toBe(0);
    expect(paths).toEqual([`/Agent/${encodeURIComponent(AGENT)}`, "/Memory/", "/Soul/", "/MemoryGrant/"]);
    const data = JSON.parse(readFileSync(output, "utf8"));
    expect(data.agent.id).toBe(AGENT);
    expect(data.memories).toEqual([]);
    expect(data.souls).toEqual([]);
    expect(data.grants).toEqual([]);
  }, 25_000);

  test("--include-key over an existing 0644 file publishes the new contents at 0600", async () => {
    const keysDir = join(scratch, "keys-3120");
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const seed = Buffer.alloc(32, 0xab);
    writeFileSync(join(keysDir, "agent-a.key"), seed, { mode: 0o600 });
    const output = join(scratch, "existing-wide.json");
    writeFileSync(output, '{"old":true}\n', { mode: 0o644 });
    chmodSync(output, 0o644);
    const inodeBefore = statSync(output).ino;

    const { code, stdout, stderr } = await runCli(
      ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", output, "--include-key", "--keys-dir", keysDir],
      { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
    );
    expect(stderr).not.toContain("could not read agent");
    expect(code).toBe(0);
    const data = JSON.parse(readFileSync(output, "utf8"));
    const st = statSync(output);
    expect(data.privateKey).toBe(seed.toString("base64"));
    expect(st.mode & 0o777).toBe(0o600);
    expect(stdout).toMatch(/Mode\s+600\b/);
    expect(stdout).not.toContain("owner-only");
    // The replacement has a new inode.
    expect(st.ino).not.toBe(inodeBefore);
  }, 25_000);

  for (const keyState of ["missing", "empty"]) {
    test(`--include-key with a ${keyState} key publishes output at 0600`, async () => {
      const keysDir = join(scratch, `keys-${keyState}-3120`);
      mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      if (keyState === "empty") writeFileSync(join(keysDir, "agent-a.key"), "", { mode: 0o600 });
      const output = join(scratch, `${keyState}-key.json`);
      writeFileSync(output, "old", { mode: 0o644 });
      chmodSync(output, 0o644);
      const { code } = await runCli(
        ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", output, "--include-key", "--keys-dir", keysDir],
        { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
      );
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8")).privateKey).toBeUndefined();
      expect(statSync(output).mode & 0o777).toBe(0o600);
    }, 25_000);
  }

  test("an export without --include-key leaves an existing 0644 output at 0644", async () => {
    const output = join(scratch, "existing-control.json");
    writeFileSync(output, '{"old":true}\n', { mode: 0o644 });
    chmodSync(output, 0o644);
    const inodeBefore = statSync(output).ino;
    const { code, stdout } = await runCli(
      ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
    );
    expect(code).toBe(0);
    const data = JSON.parse(readFileSync(output, "utf8"));
    const st = statSync(output);
    expect(data.agent.id).toBe("agent-a");
    expect(st.mode & 0o777).toBe(0o644);
    expect(st.ino).toBe(inodeBefore);
    expect(stdout).toMatch(/Mode\s+644\b/);
  }, 25_000);

  test("an export without --include-key reports and retains an existing 0600 mode", async () => {
    const output = join(scratch, "existing-private.json");
    writeFileSync(output, "old", { mode: 0o600 });
    const inodeBefore = statSync(output).ino;
    const { code, stdout } = await runCli(
      ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
      { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
    );
    expect(code).toBe(0);
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(statSync(output).ino).toBe(inodeBefore);
    expect(stdout).toMatch(/Mode\s+600\b/);
    expect(stdout).not.toContain("standard");
  }, 25_000);

  for (const [name, path] of [["memories", "/Memory/"], ["souls", "/Soul/"], ["grants", "/MemoryGrant/"]] as const) {
    test(`a failed ${name} read writes no file`, async () => {
      const output = join(scratch, `failed-${name}.json`);
      const { stderr, code, paths } = await runCli(
        ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
        { MOCK_AGENT_STATUS: "200", MOCK_FAILED_COLLECTION: path }, scratch,
      );
      expect(code).not.toBe(0);
      expect(stderr).toContain(`could not read ${name}`);
      expect(paths).toContain(path);
      expect(existsSync(output)).toBe(false);
    }, 25_000);

    test(`a malformed ${name} item writes no file`, async () => {
      const output = join(scratch, `malformed-${name}.json`);
      const { stderr, code, paths } = await runCli(
        ["export", AGENT, "--url", URL, "--admin-pass", "test-pass-1970", "--output", output],
        { MOCK_AGENT_STATUS: "200", MOCK_MALFORMED_COLLECTION: path }, scratch,
      );
      expect(code).not.toBe(0);
      expect(stderr).toContain(`could not read ${name}`);
      expect(stderr).toContain("malformed item at index 0");
      expect(paths).toContain(path);
      expect(existsSync(output)).toBe(false);
    }, 25_000);
  }

  test("--include-key normalizes PEM and base64 PKCS8 DER key files to the 32-byte seed and refuses corrupt key files", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8Der = privateKey.export({ format: "der", type: "pkcs8" });
    const expectedB64 = Buffer.from(pkcs8Der.subarray(pkcs8Der.length - 32)).toString("base64");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });

    for (const [label, contents] of [
      ["pem", pem],
      ["pkcs8-b64", pkcs8Der.toString("base64")],
    ] as const) {
      const keysDir = join(scratch, `keys-${label}-3138`);
      mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(keysDir, "agent-a.key"), contents, { mode: 0o600 });
      const output = join(scratch, `out-${label}-3138.json`);
      const { code, stderr } = await runCli(
        ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", output, "--include-key", "--keys-dir", keysDir],
        { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
      );
      expect(code, stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8")).privateKey).toBe(expectedB64);
    }

    const badKeysDir = join(scratch, "keys-corrupt-3138");
    mkdirSync(badKeysDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(badKeysDir, "agent-a.key"), "not-a-valid-key\n", { mode: 0o600 });
    const badOutput = join(scratch, "out-corrupt-3138.json");
    const badResult = await runCli(
      ["export", "agent-a", "--url", URL, "--admin-pass", "test-pass-1970", "--output", badOutput, "--include-key", "--keys-dir", badKeysDir],
      { MOCK_AGENT_STATUS: "200", MOCK_AGENT_ID: "agent-a" }, scratch,
    );
    expect(badResult.code).not.toBe(0);
    expect(badResult.stderr).toContain("could not read key file");
    expect(existsSync(badOutput)).toBe(false);
  }, 45_000);
});
