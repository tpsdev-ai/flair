import { expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/mcp.ts";

bindCli({
  resolveOpsPort: () => 9926,
  privKeyPath: (id) => `/tmp/anvil-3466-${id}.priv`,
  pubKeyPath: (id) => `/tmp/anvil-3466-${id}.pub`,
  b64url: () => "",
});

const MARKER = "https://u:SECRETUSER@flair.example.com/SECRETPATH?q=SECRETQ#SECRETF";
const MARKERS = ["SECRETUSER", "SECRETPATH", "SECRETQ", "SECRETF"];

async function runCli(args: string[], expectFetch: boolean): Promise<string> {
  const exit = process.exit;
  const fetchImpl = globalThis.fetch;
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  let calls = 0;
  try {
    process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
    globalThis.fetch = (async () => { calls++; throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
    console.log = console.error = (...parts) => { output.push(parts.join(" ")); };
    const program = new Command();
    register(program);
    await expect(program.parseAsync(["node", "flair", ...args])).rejects.toThrow("exit 1");
    expect(calls > 0, output.join("\n")).toBe(expectFetch);
  } finally {
    process.exit = exit;
    globalThis.fetch = fetchImpl;
    console.log = log;
    console.error = error;
  }
  return output.join("\n");
}

test("enable human output prints no part of the refused issuer", async () => {
  const output = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", MARKER,
    "--admin-pass", "fixture", "--dry-run",
  ], false);
  for (const marker of MARKERS) expect(output).not.toContain(marker);
  expect(output).toContain("https://flair.example.com");
});

test("enable --json prints no part of the refused issuer", async () => {
  const output = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", MARKER,
    "--admin-pass", "fixture", "--dry-run", "--json",
  ], false);
  for (const marker of MARKERS) expect(output).not.toContain(marker);
});

test("grant stderr prints no part of an unreachable issuer", async () => {
  const output = await runCli(["mcp", "grant", "agent-a", "--issuer", MARKER], true);
  for (const marker of MARKERS) expect(output).not.toContain(marker);
  expect(output).toContain("isn't answering at https://flair.example.com");
});

test("revoke stderr prints no part of an unreachable issuer", async () => {
  const output = await runCli(["mcp", "revoke", "agent-a", "--issuer", MARKER], true);
  for (const marker of MARKERS) expect(output).not.toContain(marker);
  expect(output).toContain("isn't answering at https://flair.example.com");
});
