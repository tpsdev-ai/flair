/**
 * Socket-free command tests for `flair principal promote` (flair#3452, moved
 * onto the server-side AgentAdminMutation command by flair#3489 slice 2a).
 *
 * The stored-kind decision is the server's now (it reads the row under the
 * Agent write lock). These socket-free cases pin the CLI's response
 * rendering, command construction, credential use and tier validation.
 * test/integration/principal-promote-kind-3452.test.ts exercises
 * the actual stored-kind decision and the unchanged row on real Harper.
 * The CLI still checks the tier argument, requires the local proven target and
 * the resolved admin credential, and requires the answer to confirm the
 * requested stored tier — that stored-tier confirmation is part of this port.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

const EXIT = "__principal_exit__";
const OPS_PORT = 19925;
const HTTP_PORT = 19926;
const POST_URL = `http://127.0.0.1:${HTTP_PORT}/AgentAdminMutation`;
const AUTH = `Basic ${Buffer.from("admin:throwaway-not-a-secret").toString("base64")}`;
interface Call { url: string; init: RequestInit; body: any }

function fakePair(): void {
  setInstancePairOsReadsForTests({
    listeners: () => ({ kind: "listeners", pids: [4242] }),
    birth: () => ({ kind: "birth", id: "pid-4242" }),
    commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
  });
}

async function invokePromote(
  answer: (call: Call) => Response,
  args: string[] = ["principal", "promote", "agent-a", "endorsed", "--admin-pass", "throwaway-not-a-secret", "--admin-user", "admin", "--ops-port", String(OPS_PORT)],
) {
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
      await cmd.parseAsync(args, { from: "user" });
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      const match = err.message.match(/^__principal_exit__:(\d+)$/);
      exitCode = match ? Number(match[1]) : null;
    }
    return { exitCode: exitCode ?? (process.exitCode ? process.exitCode : null), errors: errors.join("\n"), logs: logs.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    process.exitCode = typeof oldExitCode === "number" ? oldExitCode : 0;
    console.error = oldError;
    console.log = oldLog;
  }
}

/** The pair proof's configuration answer. */
function configAnswer(call: Call): Response {
  if (call.body.operation !== "get_configuration") throw new Error(`unexpected request ${call.url}`);
  return Response.json({
    http: { port: `127.0.0.1:${HTTP_PORT}` },
    operationsApi: { network: { port: OPS_PORT } },
  });
}

const commandCalls = (calls: Call[]) => calls.filter((call) => call.url === POST_URL);

const promoted = (tier = "endorsed") => Response.json({
  op: "promote",
  update_hashes: ["agent-a"],
  skipped_hashes: [],
  stored: { id: "agent-a", defaultTrustTier: tier, updatedAt: "2026-12-20T12:00:00.000Z" },
});

beforeEach(() => {
  resetCommandInstanceGuards();
  simulateProvableInstances();
  fakePair();
});

describe("principal promote CLI response rendering after slice 2a", () => {
  for (const [label, code] of [
    ["a surface row", "surface_principal_dormant"],
    ["a service row", "principal_policy_invalid"],
    ["an explicit null kind", "principal_policy_invalid"],
    ["an unknown kind", "principal_policy_invalid"],
  ] as const) {
    test(`${label}: a server 403 ${code} is rendered, one command, no success line`, async () => {
      const result = await invokePromote((call) =>
        call.url === POST_URL ? Response.json({ error: code }, { status: 403 }) : configAnswer(call));
      expect(result.exitCode).toBe(1);
      expect(commandCalls(result.calls)).toHaveLength(1);
      expect(result.errors).toContain(code);
      expect(result.logs).toBe("");
    });
  }

  test("a confirmed server success is rendered once with the requested tier", async () => {
    const result = await invokePromote((call) => (call.url === POST_URL ? promoted() : configAnswer(call)));
    expect(result.exitCode).toBeNull();
    expect(commandCalls(result.calls)).toHaveLength(1);
    expect(commandCalls(result.calls)[0].body).toEqual({ op: "promote", id: "agent-a", defaultTrustTier: "endorsed" });
    expect(new Headers(commandCalls(result.calls)[0].init.headers).get("authorization")).toBe(AUTH);
    expect(result.logs.split("\n").filter((line) => line.includes("trust tier set to 'endorsed'"))).toHaveLength(1);
  });

  for (const [label, answer] of [
    ["a thrown fetch", () => { throw new TypeError("connect ECONNREFUSED"); }],
    ["a 503", () => Response.json({ error: "agent_lookup_failed" }, { status: 503 })],
    ["an untyped 404", () => new Response("not found", { status: 404 })],
    ["malformed JSON", () => new Response("not json", { status: 200 })],
    ["a successful non-object", () => Response.json([{ id: "agent-a" }])],
  ] as const) {
    test(`an unreadable target (${label}) refuses and never prints the success line`, async () => {
      const result = await invokePromote((call) => (call.url === POST_URL ? answer() : configAnswer(call)));
      expect(result.exitCode).toBe(1);
      expect(result.logs).toBe("");
      expect(commandCalls(result.calls)).toHaveLength(1);
    });
  }

  test("a 200 that does not confirm the stored tier never reports success", async () => {
    const result = await invokePromote((call) => (call.url === POST_URL
      ? Response.json({
          op: "promote",
          update_hashes: ["agent-a"],
          skipped_hashes: [],
          stored: { id: "agent-a", defaultTrustTier: "unverified", updatedAt: "2026-12-20T12:00:00.000Z" },
        })
      : configAnswer(call)));
    expect(result.exitCode).toBe(1);
    expect(result.logs).toBe("");
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).toContain("malformed success response");
  });

  test("an untyped 404 names the upgrade and a 502 does not", async () => {
    const missing = await invokePromote((call) => (call.url === POST_URL ? new Response("not found", { status: 404 }) : configAnswer(call)));
    expect(missing.exitCode).toBe(1);
    expect(missing.errors).toContain("Upgrade the instance");
    const serverError = await invokePromote((call) => (call.url === POST_URL ? new Response("bad gateway", { status: 502 }) : configAnswer(call)));
    expect(serverError.exitCode).toBe(1);
    expect(serverError.errors).not.toContain("Upgrade the instance");
    expect(serverError.errors).toContain("HTTP 502");
  });

  test("an invalid tier is refused before any request", async () => {
    const result = await invokePromote(() => promoted(), [
      "principal", "promote", "agent-a", "trusted", "--admin-pass", "throwaway-not-a-secret", "--ops-port", String(OPS_PORT),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("tier must be one of");
    expect(result.calls).toHaveLength(0);
  });
});
