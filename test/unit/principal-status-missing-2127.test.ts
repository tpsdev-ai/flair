/**
 * flair#2127 — `flair principal disable|enable|promote` must refuse a missing
 * principal by name, never report success, and never treat an unreadable
 * answer as absence.
 *
 * After flair#3489 slice 2a the local path sends one command to the served
 * HTTP port discovered from the proven ops/HTTP pair, so this file runs the
 * command in-process with an injected fetch and a simulated listener table
 * (the pattern test/unit/principal-disable-remote-2114.test.ts uses) instead of
 * spawning a CLI against a stub that no listener proof could accept.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

const EXIT = "__principal_exit__";
const OPS_PORT = 21270;
const HTTP_PORT = 21271;
const POST_URL = `http://127.0.0.1:${HTTP_PORT}/AgentAdminMutation`;

interface Call { url: string; init: RequestInit; body: any }

async function runCli(args: string[], answer: (call: Call) => Response) {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldExitCode = process.exitCode;
  const oldError = console.error;
  const oldLog = console.log;
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    process.exitCode = 0;
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(" ")); };
    console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) };
      calls.push(call);
      return answer(call);
    }) as typeof fetch;
    bindCli({ resolveOpsPort: () => OPS_PORT } as any);
    const cmd = new Command();
    register(cmd);
    let exitCode: number | null = null;
    try {
      await cmd.parseAsync(["principal", ...args], { from: "user" });
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      const match = err.message.match(/^__principal_exit__:(\d+)$/);
      exitCode = match ? Number(match[1]) : null;
    }
    return { exitCode: exitCode ?? (process.exitCode ? process.exitCode : null), stdout: logs.join("\n"), stderr: errors.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    process.exitCode = oldExitCode;
    console.error = oldError;
    console.log = oldLog;
  }
}

function pairAnswer(call: Call): Response {
  if (call.body.operation !== "get_configuration") throw new Error(`unexpected request ${call.url}`);
  return Response.json({
    http: { port: `127.0.0.1:${HTTP_PORT}` },
    operationsApi: { network: { port: OPS_PORT } },
  });
}

const statusArgs = (verb: string, id: string) => [verb, id, "--ops-port", String(OPS_PORT), "--admin-pass", "local-pass-2127"];
const promoteArgs = (id: string) => ["promote", id, "endorsed", "--ops-port", String(OPS_PORT), "--admin-pass", "local-pass-2127"];

beforeEach(() => {
  resetCommandInstanceGuards();
  simulateProvableInstances();
  setInstancePairOsReadsForTests({
    listeners: () => ({ kind: "listeners", pids: [4242] }),
    birth: () => ({ kind: "birth", id: "pid-4242" }),
    commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
  });
});

const commandCalls = (calls: Call[]) => calls.filter((call) => call.url === POST_URL);

describe("a missing principal (flair#2127)", () => {
  for (const [verb, id] of [["disable", "alice"], ["enable", "bob"]] as const) {
    test(`${verb}: a missing id refuses by name and reports no success`, async () => {
      const result = await runCli(statusArgs(verb, id), (call) =>
        call.url === POST_URL ? Response.json({ error: "agent_not_found" }, { status: 404 }) : pairAnswer(call));
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`no principal ${id}`);
      expect(result.stdout).not.toContain("Principal");
      expect(commandCalls(result.calls)).toHaveLength(1);
    });
  }

  test("an existing principal prints the stored status", async () => {
    const result = await runCli(statusArgs("disable", "alice"), (call) =>
      call.url === POST_URL
        ? Response.json({ op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } })
        : pairAnswer(call));
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Principal 'alice' deactivated (stored status: deactivated)");
    expect(commandCalls(result.calls)[0].body).toEqual({ op: "status", id: "alice", status: "deactivated" });
  });

  test("an unusable answer is never reported as a missing principal", async () => {
    const result = await runCli(statusArgs("disable", "alice"), (call) =>
      call.url === POST_URL ? Response.json({ error: "agent_lookup_failed" }, { status: 503 }) : pairAnswer(call));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain("no principal");
    expect(result.stdout).not.toContain("deactivated");
  });

  test("promote: an absent target refuses by name and reports no success", async () => {
    const result = await runCli(promoteArgs("carol"), (call) =>
      call.url === POST_URL ? Response.json({ error: "agent_not_found" }, { status: 404 }) : pairAnswer(call));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no principal carol");
    expect(result.stdout).not.toContain("trust tier set");
    expect(commandCalls(result.calls)).toHaveLength(1);
  });
});
