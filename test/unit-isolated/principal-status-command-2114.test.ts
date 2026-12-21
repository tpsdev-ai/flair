/**
 * Socket-free command tests for the remote principal admin control.
 *
 * Slice 2a moved `flair principal disable|enable` onto the served instance's
 * `POST /AgentAdminMutation`. These cases cover target selection, the one
 * command request, success for a confirmed matching answer, refusal of a
 * wrong-id answer and of wrong, missing, null and unexpected stored statuses,
 * an unrecognized refusal code and a redirect. Further stored-status cases and
 * the untyped 404/405 fallback are in
 * test/unit/principal-disable-remote-2114.test.ts.
 *
 * test/unit/principal-status-missing-2127.test.ts replaces its legacy
 * disable/enable operations-path cases with in-process command cases for those
 * converted commands; its `flair principal add` regressions are unchanged and
 * spawn the CLI.
 */
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";

const EXIT = "__principal_exit__";
interface Call { url: string; init: RequestInit; body: any }

async function invoke(
  verb: "disable" | "enable",
  flags: string[],
  answer: (call: Call, index: number) => Promise<Response> | Response,
  env: Record<string, string> = {},
) {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldExitCode = process.exitCode;
  const oldError = console.error;
  const oldLog = console.log;
  const oldEnv = Object.fromEntries(["FLAIR_URL", "FLAIR_TARGET", "FLAIR_OPS_TARGET", "FLAIR_ADMIN_PASS"].map((key) => [key, process.env[key]]));
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    for (const key of Object.keys(oldEnv)) process.env[key] = env[key] ?? "";
    process.exitCode = 0;
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body)) };
      calls.push(call);
      return answer(call, calls.length - 1);
    }) as typeof fetch;
    bindCli({ resolveOpsPort: () => 19925 } as any);
    const cmd = new Command();
    register(cmd);
    let exited = false;
    try { await cmd.parseAsync(["principal", verb, "alice", ...flags], { from: "user" }); }
    catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      exited = true;
    }
    // The command sets `process.exitCode` and returns; a direct `process.exit`
    // is still trapped above.
    return { exited: exited || process.exitCode !== 0, errors: errors.join("\n"), logs: logs.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    process.exitCode = typeof oldExitCode === "number" ? oldExitCode : 0;
    console.error = oldError;
    console.log = oldLog;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

const remote = ["--instance", "https://flair.example.com", "--admin-pass", "target-pass"];
const POST_URL = "https://flair.example.com/AgentAdminMutation";

/** A confirmed 200 for one status command. */
const confirmed = (id: string, status: string) => Response.json({
  op: "status",
  update_hashes: [id],
  skipped_hashes: [],
  stored: { id, status, updatedAt: "2026-12-20T12:00:00.000Z" },
});

describe("principal state command, socket-free", () => {
  test("explicit instance and credential beat ambient targets; one bounded, manual-redirect command", async () => {
    const result = await invoke("disable", remote, () => confirmed("alice", "deactivated"), {
      FLAIR_URL: "https://wrong.example", FLAIR_TARGET: "https://wrong.example", FLAIR_OPS_TARGET: "https://wrong.example", FLAIR_ADMIN_PASS: "local-pass",
    });
    expect(result.exited).toBe(false);
    expect(result.calls.map((c) => c.url)).toEqual([POST_URL]);
    expect(new Headers(result.calls[0].init.headers).get("authorization")).toBe(
      `Basic ${Buffer.from("admin:target-pass").toString("base64")}`,
    );
    expect(result.calls[0].init.redirect).toBe("manual");
    expect(result.calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(result.calls[0].init.method).toBe("POST");
    expect(result.calls[0].body).toEqual({ op: "status", id: "alice", status: "deactivated" });
    expect(result.logs).toContain("deactivated");
  });

  test("enable reports success for a confirmed matching active answer", async () => {
    const result = await invoke("enable", remote, (call) =>
      (call.body.op === "status" && call.body.status !== "active" ? Response.json({ error: "invalid_agent_command" }, { status: 400 }) : confirmed("alice", "active")));
    expect(result.exited).toBe(false);
    expect(result.calls[0].body).toEqual({ op: "status", id: "alice", status: "active" });
    expect(result.logs).toContain("activated");
  });

  test("a matching state for another principal refuses success", async () => {
    const result = await invoke("disable", remote, () => confirmed("mallory", "deactivated"));
    expect(result.exited).toBe(true);
    expect(result.logs).toBe("");
    expect(result.errors).toContain("outcome not confirmed");
  });

  for (const [label, body] of [
    ["wrong-status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "active", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["missing-status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["null-status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: null, updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["unexpected-status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "suspended", updatedAt: "2026-12-20T12:00:00.000Z" } }],
  ] as const) {
    test(`disable: a ${label} answer exits unsuccessfully with empty console.log`, async () => {
      const result = await invoke("disable", remote, () => Response.json(body));
      expect(result.exited).toBe(true);
      expect(result.logs).toBe("");
      expect(result.errors).not.toContain("suspended");
    });
  }

  test("a denial does not echo an unrecognized code, and a redirect is refused before any fallback", async () => {
    const denied = await invoke("disable", remote, () => Response.json({ error: "secret-response-token" }, { status: 400 }));
    expect(denied.exited).toBe(true);
    expect(denied.logs).toBe("");
    expect(denied.errors).not.toContain("secret-response-token");
    expect(denied.errors).toContain("HTTP 400, unrecognized code");
    const redirected = await invoke("disable", remote, () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example" } }));
    expect(redirected.exited).toBe(true);
    expect(redirected.calls).toHaveLength(1);
    expect(redirected.errors).toContain("outcome not confirmed");
  });

  test("a fetch error prints neither the raw error nor the target's query", async () => {
    const result = await invoke("disable", ["--instance", "https://flair.example.com/?token=topsecret", "--admin-pass", "target-pass"], () => {
      throw Object.assign(new Error("raw fetch topsecret user:pass"), { cause: { code: "ECONNREFUSED" } });
    });
    expect(result.exited).toBe(true);
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("topsecret");
    expect(result.errors).not.toContain("raw fetch");
    expect(result.errors).toContain("connection failed");
  });
});
