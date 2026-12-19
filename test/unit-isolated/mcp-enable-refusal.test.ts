import { expect, mock, spyOn, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { tempDir } from "../helpers/temp-dir.ts";
import { NON_CANONICAL_TARGETS, UNSPECIFIED_TARGETS } from "../helpers/mcp-enable-target-shapes.ts";

let prompts = 0;
mock.module("node:readline", () => ({
  createInterface: () => ({
    question: (_question: string, answer: (value: string) => void) => { prompts++; answer("fixture"); },
    close: () => {},
  }),
}));
// flair#3460: a call-through spy, so a test sees whether the refusal came from
// enableMcp itself and not from an earlier CLI exit that prints the same text.
const enableMcpSpy = spyOn(await import("../../src/lib/mcp-enable.ts"), "enableMcp");
const { register } = await import("../../src/commands/mcp.ts");

for (const [instance, issuer, fabric, refusal] of [
  ["http://127.0.0.1:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://localhost:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://[::1]:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://localhost.:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://LOCALHOST.:9926", "https://mcp.example.com", true, "Use http://localhost.:9926"],
  ["http://sub.localhost.:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://[::ffff:127.0.0.1]:9926", "https://mcp.example.com", true, "Use http://[::ffff:7f00:1]:9926"],
  ["http://[::ffff:7f00:1]:9926", "https://mcp.example.com", true, "--fabric cannot be used with a loopback or unspecified target"],
  ["http://[0:0:0:0:0:ffff:127.1.2.3]:9926", "https://mcp.example.com", true, "Use http://[::ffff:7f01:203]:9926"],
  ["http://LOCALHOST.:9926", undefined, false, "Use http://localhost.:9926"],
  ...UNSPECIFIED_TARGETS.map(instance => [instance, "https://mcp.example.com", true, instance === new URL(instance).origin
    ? "--fabric cannot be used with a loopback or unspecified target" : `Use ${new URL(instance).origin}`] as const),
  ...NON_CANONICAL_TARGETS.map(([instance, canonical]) => [instance, "https://mcp.example.com", false, `Use ${canonical}`] as const),
  ["https://acme.harperfabric.com", "https://[fd00::1]", false, "Issuer refused:"],
  ["https://acme.harperfabric.com", "https://[fe80::1]", false, "Issuer refused:"],
  ["https://acme.harperfabric.com", "https://[::ffff:192.168.1.1]", false, "--issuer must be an absolute http(s) origin"],
  ["https://acme.harperfabric.com", "https://0.1.2.3", false, "Issuer refused: local hostname or loopback, unspecified, reserved 0.0.0.0/8, private or link-local IP literal."],
  ["https://acme.harperfabric.com", "not a url", false, "got <unparseable value>"],
] as const) {
  test.each([false, true])(`CLI refuses ${instance}, issuer=${issuer}, fabric=${fabric} before prompts or writes (dryRun=%s)`, async (dryRun) => {
    const dir = tempDir("flair-enable-refusal-");
    const config = readFileSync(join(import.meta.dir, "../../config.yaml"), "utf8");
    writeFileSync(join(dir, "config.yaml"), config);
    const cwd = process.cwd();
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const exit = process.exit;
    const fetch = globalThis.fetch;
    const log = console.log;
    const error = console.error;
    const output: string[] = [];
    let calls = 0;
    prompts = 0;
    try {
      process.chdir(dir);
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
      process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
      globalThis.fetch = (async () => { calls++; throw new Error("unexpected fetch"); }) as unknown as typeof globalThis.fetch;
      console.log = console.error = (...args) => { output.push(args.join(" ")); };
      const program = new Command();
      register(program);
      await expect(program.parseAsync([
        "node", "flair", "mcp", "enable", "--instance", instance,
        ...(issuer === undefined ? [] : ["--issuer", issuer]),
        "--admin-pass", "fixture",
        "--secrets-path", join(dir, "secrets.env"),
        ...(fabric ? ["--fabric"] : []), ...(dryRun ? ["--dry-run"] : []),
      ])).rejects.toThrow("exit 1");
      expect(readdirSync(dir)).toEqual(["config.yaml"]);
      expect(readFileSync(join(dir, "config.yaml"), "utf8")).toBe(config);
      expect(output.join("\n")).toContain(refusal);
      if (issuer === "not a url") expect(output.join("\n")).not.toContain("local");
      expect(prompts).toBe(0);
      expect(calls).toBe(0);
    } finally {
      process.chdir(cwd);
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      process.exit = exit;
      globalThis.fetch = fetch;
      console.log = log;
      console.error = error;
    }
  });
}

// flair#2084: the principal kind is checked before the dry run reports
// success and before any secret is staged; the default kind (human) passes.
async function enableDryRun(extra: string[]): Promise<{ exited: string | undefined; output: string; files: string[]; calls: number; prompts: number }> {
  const dir = tempDir("flair-enable-kind-");
  writeFileSync(join(dir, "config.yaml"), readFileSync(join(import.meta.dir, "../../config.yaml"), "utf8"));
  const cwd = process.cwd();
  const exit = process.exit;
  const fetch = globalThis.fetch;
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  let calls = 0;
  let exited: string | undefined;
  prompts = 0;
  try {
    process.chdir(dir);
    process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected fetch"); }) as unknown as typeof globalThis.fetch;
    console.log = console.error = (...args) => { output.push(args.join(" ")); };
    const program = new Command();
    register(program);
    try {
      await program.parseAsync([
        "node", "flair", "mcp", "enable", "--instance", "https://acme.harperfabric.com", "--issuer", "https://mcp.example.com",
        "--admin-pass", "fixture", "--idp-client-id", "fixture-id", "--idp-client-secret", "fixture-secret", "--idp-subject", "fixture-login",
        "--secrets-path", join(dir, "secrets.env"), "--dry-run", ...extra,
      ]);
    } catch (err) {
      exited = (err as Error).message;
    }
    return { exited, output: output.join("\n"), files: readdirSync(dir), calls, prompts };
  } finally {
    process.chdir(cwd);
    process.exit = exit;
    globalThis.fetch = fetch;
    console.log = log;
    console.error = error;
  }
}

test("mcp-enable:reject-invalid-principal-kind", async () => {
  const result = await enableDryRun(["--principal-kind", "surface"]);
  expect(result.exited, result.output).toBe("exit 1");
  expect(result.output).toContain('principal kind: invalid_agent_kind: the supplied Agent kind "surface"');
  expect(result.output).toContain("Nothing was changed.");
  expect(result.output).not.toContain("dry-run: no remote calls were made.");
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.calls).toBe(0);
  expect(result.prompts).toBe(0);
});

// flair#3452: in these four ordinary enable cases with otherwise valid options,
// an unsupported principal kind on a terminal (with or without --json, with or
// without the three prompted IdP values supplied by flag) or without one calls
// enableMcp once and gets its kind refusal, with no prompt, no fetch from the
// command and no change.
async function enableUnsupportedKind(tty: boolean, extra: string[]) {
  const dir = tempDir("flair-enable-kind-tty-");
  const config = readFileSync(join(import.meta.dir, "../../config.yaml"), "utf8");
  writeFileSync(join(dir, "config.yaml"), config);
  const cwd = process.cwd();
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const exit = process.exit;
  const fetch = globalThis.fetch;
  const log = console.log;
  const error = console.error;
  const stdout: string[] = [];
  const stderr: string[] = [];
  let calls = 0;
  let exited: string | undefined;
  prompts = 0;
  enableMcpSpy.mockClear();
  try {
    process.chdir(dir);
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: tty });
    process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected fetch"); }) as unknown as typeof globalThis.fetch;
    console.log = (...args) => { stdout.push(args.join(" ")); };
    console.error = (...args) => { stderr.push(args.join(" ")); };
    const program = new Command();
    register(program);
    try {
      await program.parseAsync([
        "node", "flair", "mcp", "enable", "--instance", "https://acme.harperfabric.com", "--issuer", "https://mcp.example.com",
        "--admin-pass", "fixture", "--secrets-path", join(dir, "secrets.env"), "--principal-kind", "surface", ...extra,
      ]);
    } catch (err) {
      exited = (err as Error).message;
    }
    return {
      exited, stdout: stdout.join("\n"), stderr: stderr.join("\n"), calls, prompts,
      enableCalls: enableMcpSpy.mock.calls.length,
      enableResult: enableMcpSpy.mock.calls.length === 1 ? await enableMcpSpy.mock.results[0]!.value : undefined,
      files: readdirSync(dir), configUnchanged: readFileSync(join(dir, "config.yaml"), "utf8") === config,
    };
  } finally {
    process.chdir(cwd);
    if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    process.exit = exit;
    globalThis.fetch = fetch;
    console.log = log;
    console.error = error;
  }
}

test("mcp-enable:reject-invalid-principal-kind-before-prompts", async () => {
  const result = await enableUnsupportedKind(true, []);
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.exited, output).toBe("exit 1");
  expect(result.enableCalls).toBe(1);
  expect(result.enableResult).toMatchObject({ ok: false, failedStep: "principal-kind-check" });
  expect(result.stdout).toContain('principal kind: invalid_agent_kind: the supplied Agent kind "surface"');
  expect(result.stdout).toContain("Nothing was changed.");
  expect(result.prompts).toBe(0);
  expect(result.calls).toBe(0);
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.configUnchanged).toBe(true);
});

test("mcp-enable:reject-invalid-principal-kind-json-on-tty", async () => {
  const result = await enableUnsupportedKind(true, ["--json"]);
  expect(result.exited, `${result.stdout}\n${result.stderr}`).toBe("exit 1");
  const parsed = JSON.parse(result.stdout);
  expect(result.enableCalls).toBe(1);
  expect(parsed).toEqual(JSON.parse(JSON.stringify(result.enableResult)));
  expect(parsed.ok).toBe(false);
  expect(parsed.failedStep).toBe("principal-kind-check");
  expect(result.stderr).toBe("");
  expect(result.prompts).toBe(0);
  expect(result.calls).toBe(0);
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.configUnchanged).toBe(true);
});

test("mcp-enable:reject-invalid-principal-kind-non-tty", async () => {
  const result = await enableUnsupportedKind(false, []);
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.exited, output).toBe("exit 1");
  expect(result.enableCalls).toBe(1);
  expect(result.enableResult).toMatchObject({ ok: false, failedStep: "principal-kind-check" });
  expect(result.stdout).toContain('principal kind: invalid_agent_kind: the supplied Agent kind "surface"');
  expect(result.prompts).toBe(0);
  expect(result.calls).toBe(0);
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.configUnchanged).toBe(true);
});

test("mcp-enable:reject-invalid-principal-kind-idp-flags-on-tty", async () => {
  const result = await enableUnsupportedKind(true, [
    "--idp-client-id", "fixture-client-id", "--idp-client-secret", "fixture-client-secret", "--idp-subject", "fixture-subject",
  ]);
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.exited, output).toBe("exit 1");
  expect(result.enableCalls).toBe(1);
  expect(result.enableResult).toMatchObject({ ok: false, failedStep: "principal-kind-check" });
  expect(result.stdout).toContain('principal kind: invalid_agent_kind: the supplied Agent kind "surface"');
  expect(output).not.toContain("fixture-client-secret");
  expect(result.prompts).toBe(0);
  expect(result.calls).toBe(0);
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.configUnchanged).toBe(true);
});

test("mcp-enable:accept-human-default", async () => {
  const result = await enableDryRun([]);
  expect(result.exited, result.output).toBeUndefined();
  expect(result.output).toContain("dry-run: no remote calls were made.");
  expect(result.output).not.toContain("invalid_agent_kind");
  expect(result.files).toEqual(["config.yaml"]);
  expect(result.calls).toBe(0);
});
