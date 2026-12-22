/**
 * principal-link-cli.test.ts — the `flair principal link|unlink|links` PRE-FLIGHT
 * (flair#2115), driven through the built CLI so the flags, exit codes and
 * refusal text are the ones an operator sees.
 *
 * Except for one control, every case here is refused BEFORE any operations call,
 * and the assertion is that the CLI printed its OWN refusal rather than a fetch
 * error: a refusal that only happens after a call is not a refusal. The control
 * calls a `.invalid` name, which never resolves.
 *
 * The mapping controls themselves are measured in principal-link.test.ts, where
 * an injected fetch serves an in-memory store and every URL is asserted; the
 * commands target a REMOTE instance (the address `flair mcp enable` derives, the
 * instance host at the hosted ops port), so no test here talks to a real one.
 */
import { describe, test, expect, beforeAll } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { tempDir } from "../helpers/temp-dir.js";
import { nodeBin } from "../helpers/node-runtime.js";

/** A public-shaped origin that never resolves: if the command reached the
 *  network at all, the failure would be a DNS/connection error, not its own. */
const UNREACHABLE = "https://flair.invalid";

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const cliPath = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
  // HOME-isolated: the run must never read this machine's ~/.flair. tempDir()
  // registers the removal in the same call (flair#1889).
  const home = tempDir("flair-2115-cli-");
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, HOME: home, FLAIR_URL: "", FLAIR_ADMIN_PASS: "", ...env };
    const child = spawn(nodeBin({ env: childEnv }), [cliPath, ...args], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      // A literal: the CLI-spawn budget gate (flair#1807/#1825) reads a literal
      // token, and a new test may not arrive with its own baseline exception.
      timeout: 20_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(
          new Error(
            childOverranDeadline("flair CLI", cliLeg(args), 20_000, {
              status: code,
              signal,
              elapsedMs: Date.now() - startedAt,
              stdout,
              stderr,
            }),
          ),
        );
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

describe("flair principal link / unlink / links pre-flight (flair#2115)", () => {
  beforeAll(() => {
    ensureCliBuild();
  }, 120_000);

  test("no --instance (or FLAIR_URL) is refused by name", async () => {
    const out = await runCli(["principal", "link", "alice", "--idp-subject", "octocat"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("--instance is required");
    expect(out.stdout).toBe("");
  }, 25_000);

  test("no --idp-subject is refused by name", async () => {
    const out = await runCli(["principal", "link", "alice", "--instance", UNREACHABLE, "--admin-pass", "pw"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("--idp-subject <login> is required");
  }, 25_000);

  test("no admin credential is refused by name, before any operations call", async () => {
    const out = await runCli(["principal", "link", "alice", "--instance", UNREACHABLE, "--idp-subject", "octocat"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("--admin-pass <pass> is required for a REMOTE target");
    // The refusal is the command's own, not a network error: nothing dialled out.
    expect(out.stderr).not.toMatch(/fetch failed|ENOTFOUND|EAI_AGAIN|HTTP \d/);
    expect(out.stdout).toBe("");
  }, 25_000);

  // A target the target policy refuses must be refused before any call.
  // No input here derives an ops target on THIS machine (the library refuses
  // loopback before it derives anything, and the per-input no-request proofs
  // run against an injected fetch in test/unit/principal-link.test.ts).
  const REFUSED_INSTANCES: Array<[string, string]> = [
    ["http://flair.invalid", "a remote origin over plain HTTP"],
    ["ftp://flair.invalid", "a non-HTTP scheme"],
    ["not-a-url", "an unparseable value"],
    ["https://10.0.0.1", "an RFC1918 address"],
    ["https://169.254.0.1", "a link-local address"],
    ["https://[fd00::1]", "an IPv6 unique-local address"],
    ["https://[fe80::1]", "an IPv6 link-local address"],
  ];

  for (const [instance, what] of REFUSED_INSTANCES) {
    test(`refuses ${what} before any call`, async () => {
      const out = await runCli(["principal", "links", "alice", "--instance", instance, "--admin-pass", "pw"]);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("--instance must be an HTTPS URL whose host is not");
      expect(out.stderr).not.toMatch(/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|HTTP \d/);
      expect(out.stdout).toBe("");
    }, 25_000);
  }

  // A badly written target is refused before --admin-pass-file is read and before a
  // request to the target, on every mapping command, with one complete message that
  // does not repeat the target.
  const FORM_MESSAGE =
    "Error: invalid target in --instance or FLAIR_URL. Pass https://host:port. " +
    "The hostname cannot be http or https. Remove any second ://.\n";

  const BAD_TARGETS: Array<[string, string]> = [
    ["https://https://flair.example:19926", "a stacked https scheme"],
    ["http://http://flair.example:19926", "a stacked http scheme"],
    ["https://https", "a hostname of https"],
    ["https://http.:19926", "a hostname of http with a trailing dot"],
    ["https://flair.example/?next=https://other.example/", "a second :// in the query"],
    ["https://flair.example:bad/?next=https://other.example/", "a second :// after an unreadable port"],
    ["ftp://flair.example/?next=https://other.example/", "a second :// under another scheme"],
    ["https:/flair.example", "a broken scheme delimiter"],
    ["https:flair.example", "a missing :// delimiter"],
  ];

  const MAPPING_COMMANDS: Array<[string, string[]]> = [
    ["link", ["principal", "link", "alice", "--idp-subject", "octocat"]],
    ["unlink", ["principal", "unlink", "alice", "--idp-subject", "octocat"]],
    ["links", ["principal", "links", "alice"]],
  ];

  const REMOTE_PASSWORD_REFUSAL = "--admin-pass <pass> is required for a REMOTE target";

  /** Run the CLI with every global fetch recorded, sent or not. */
  async function runRecorded(args: string[], env: Record<string, string> = {}) {
    const dir = tempDir("flair-3511-fetch-");
    const log = join(dir, "fetch.log");
    const preload = join(dir, "record-fetch.mjs");
    writeFileSync(log, "");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  appendFileSync(${JSON.stringify(log)}, String(input?.url ?? input) + "\\n");
  return real(input, init);
};
`,
    );
    const out = await runCli(args, { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
    return { ...out, fetched: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  }

  test("control: the recorder sees the request of a well-formed target", async () => {
    const out = await runRecorded(["principal", "links", "alice", "--instance", UNREACHABLE, "--admin-pass", "pw"]);
    expect(out.code).toBe(1);
    expect(out.fetched.length).toBeGreaterThan(0);
    expect(out.fetched[0]).toContain("flair.invalid");
  }, 25_000);

  for (const [command, argv] of MAPPING_COMMANDS) {
    for (const [instance, what] of BAD_TARGETS) {
      test(`refuses ${what} (${command})`, async () => {
        const out = await runRecorded([...argv, "--instance", instance, "--admin-pass", "pw-marker-3511"]);
        expect(out.code).toBe(1);
        expect(out.stdout).toBe("");
        expect(out.stderr).toBe(FORM_MESSAGE);
        expect(out.fetched).toEqual([]);
      }, 25_000);
    }

    test(`refuses a badly written target before reading --admin-pass-file (${command})`, async () => {
      const dir = tempDir("flair-3511-pass-");
      const missing = join(dir, "missing");
      const empty = join(dir, "empty");
      writeFileSync(empty, "", { mode: 0o600 });
      for (const file of [missing, empty]) {
        const refused = await runCli([...argv, "--instance", "https://https", "--admin-pass-file", file]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toBe(FORM_MESSAGE);
        // Control: with a well-formed target the same file is read and refused.
        const read = await runCli([...argv, "--instance", UNREACHABLE, "--admin-pass-file", file]);
        expect(read.code).toBe(1);
        expect(read.stderr).toContain(file);
      }
    }, 100_000);

    test(`FLAIR_URL is checked like --instance, and --instance wins (${command})`, async () => {
      const bad = "https://https://flair.example:19926";
      const fromEnv = await runRecorded([...argv, "--admin-pass", "pw-marker-3511"], { FLAIR_URL: bad });
      expect(fromEnv.code).toBe(1);
      expect(fromEnv.stderr).toBe(FORM_MESSAGE);
      expect(fromEnv.fetched).toEqual([]);
      const cleanEnv = await runCli(argv, { FLAIR_URL: UNREACHABLE });
      expect(cleanEnv.stderr).toContain(REMOTE_PASSWORD_REFUSAL);
      const cleanFlag = await runCli([...argv, "--instance", UNREACHABLE], { FLAIR_URL: bad });
      expect(cleanFlag.stderr).toContain(REMOTE_PASSWORD_REFUSAL);
      const badFlag = await runCli([...argv, "--instance", bad], { FLAIR_URL: UNREACHABLE });
      expect(badFlag.stderr).toBe(FORM_MESSAGE);
    }, 100_000);
  }

  test("a cleanly formed target is still judged by the old rules", async () => {
    const rfc1918 = await runCli(["principal", "links", "alice", "--instance", "https://10.0.0.1", "--admin-pass", "pw"]);
    expect(rfc1918.code).toBe(1);
    expect(rfc1918.stderr).toContain("--instance must be an HTTPS URL whose host is not");
    const noPass = await runCli(["principal", "link", "alice", "--idp-subject", "octocat", "--instance", UNREACHABLE]);
    expect(noPass.code).toBe(1);
    expect(noPass.stderr).toContain("--admin-pass <pass> is required for a REMOTE target");
  }, 25_000);
});
