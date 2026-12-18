/** Socket-free command tests for `flair principal promote` (flair#3452). */
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";

const EXIT = "__principal_exit__";
interface Call { url: string; init: RequestInit; body: any }

async function invokePromote(answer: (call: Call) => Response) {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldError = console.error;
  const oldLog = console.log;
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body)) };
      calls.push(call);
      return answer(call);
    }) as typeof fetch;
    bindCli({ resolveOpsPort: () => 19925 } as any);
    const cmd = new Command();
    register(cmd);
    let exited = false;
    try {
      await cmd.parseAsync(
        ["principal", "promote", "agent-a", "endorsed", "--admin-pass", "throwaway-not-a-secret", "--ops-port", "19925"],
        { from: "user" },
      );
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      exited = true;
    }
    return { exited, errors: errors.join("\n"), logs: logs.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    console.error = oldError;
    console.log = oldLog;
  }
}

/** The ops answer for a read of the target row, then an update acknowledgement. */
const answerWithRow = (row: unknown) => (call: Call): Response =>
  new Response(JSON.stringify(call.body.operation === "update"
    ? { update_hashes: ["agent-a"], skipped_hashes: [] }
    : row), { status: 200 });

describe("principal promote refuses an unsupported stored kind before the update", () => {
  test("a surface row is refused surface_principal_dormant with no update", async () => {
    const result = await invokePromote(answerWithRow([{ id: "agent-a", kind: "surface" }]));
    expect(result.exited).toBe(true);
    expect(result.calls.map((c) => c.body.operation)).toEqual(["search_by_id"]);
    expect(result.errors).toContain("surface_principal_dormant");
    expect(result.logs).toBe("");
  });

  test("a service row is refused principal_policy_invalid with no update", async () => {
    const result = await invokePromote(answerWithRow([{ id: "agent-a", kind: "service" }]));
    expect(result.exited).toBe(true);
    expect(result.calls.map((c) => c.body.operation)).toEqual(["search_by_id"]);
    expect(result.errors).toContain("principal_policy_invalid");
    expect(result.logs).toBe("");
  });

  test("an explicit null kind is refused principal_policy_invalid with no update", async () => {
    const result = await invokePromote(answerWithRow([{ id: "agent-a", kind: null }]));
    expect(result.exited).toBe(true);
    expect(result.calls.map((c) => c.body.operation)).toEqual(["search_by_id"]);
    expect(result.errors).toContain("principal_policy_invalid");
  });

  test("an unreadable target read refuses with no update", async () => {
    const result = await invokePromote((call) => call.body.operation === "update"
      ? Response.json({ update_hashes: ["agent-a"] })
      : Response.json({ error: "unavailable" }, { status: 503 }));
    expect(result.exited).toBe(true);
    expect(result.calls.map((c) => c.body.operation)).toEqual(["search_by_id"]);
    expect(result.errors).toContain("could not read principal 'agent-a'");
  });

  test("an omitted kind is eligible and the tier update is sent", async () => {
    const result = await invokePromote(answerWithRow([{ id: "agent-a", name: "agent-a" }]));
    expect(result.exited).toBe(false);
    expect(result.calls.map((c) => c.body.operation)).toEqual(["search_by_id", "update"]);
    expect(result.calls[1].body.records[0]).toMatchObject({ id: "agent-a", defaultTrustTier: "endorsed" });
  });
});
