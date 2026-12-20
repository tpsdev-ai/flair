/**
 * Remote principal state changes after flair#3489 slice 2a: `flair principal
 * disable|enable` sends ONE command to the served instance's
 * `POST /AgentAdminMutation` instead of the operations API's read/update/
 * read-back sequence. `flair principal promote` was flair#2114 and remains
 * socket-free here; the remote cases stay socket-free with an injected fetch
 * (the pattern test/unit/principal-link.test.ts uses).
 *
 * The behavioural assertions of the old wire fixtures are kept: an explicit
 * --instance wins over every ambient target, a remote credential must be
 * explicit, a 2xx that does not confirm the stored status never reports
 * success, a redirect is refused, and no response body text is echoed.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

const REMOTE_HOST = "flair-remote.example";
const REMOTE_INSTANCE = `https://${REMOTE_HOST}:19926`;
const REMOTE_POST = `${REMOTE_INSTANCE}/AgentAdminMutation`;
const REMOTE_OPS = `https://${REMOTE_HOST}:9925/`;
/** A decoy ambient target the cases assert is not dialed. */
const SINK = "http://127.0.0.1:9/";
const LOCAL_OPS_PORT = 41234;
const LOCAL_HTTP_PORT = 41235;

interface Call { url: string; init: RequestInit; body: any }
interface RunResult { exited: boolean; code: number | null; errors: string; logs: string; calls: Call[] }

const EXIT = "__principal_exit__";
const ENV_KEYS = ["FLAIR_URL", "FLAIR_TARGET", "FLAIR_OPS_TARGET", "FLAIR_OPS_PORT", "FLAIR_ADMIN_PASS", "FLAIR_ADMIN_USER", "FLAIR_AGENT_ID"];

/** A Harper-shaped listener proof for the two local ports, so no process is inspected. */
function fakePair(): void {
  setInstancePairOsReadsForTests({
    listeners: () => ({ kind: "listeners", pids: [4242] }),
    birth: () => ({ kind: "birth", id: "pid-4242" }),
    commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
  });
}

async function invoke(
  args: string[],
  answer: (call: Call, index: number) => Promise<Response> | Response,
  env: Record<string, string> = {},
): Promise<RunResult> {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldError = console.error;
  const oldLog = console.log;
  const oldEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    for (const key of ENV_KEYS) process.env[key] = env[key] ?? "";
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(" ")); };
    console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) };
      calls.push(call);
      return answer(call, calls.length - 1);
    }) as typeof fetch;
    bindCli({
      resolveOpsPort: (opts: any) => Number(opts?.opsPort ?? LOCAL_OPS_PORT),
      resolveHttpPort: () => LOCAL_HTTP_PORT,
    } as any);
    const cmd = new Command();
    register(cmd);
    let exited = false;
    let code: number | null = null;
    try {
      await cmd.parseAsync(["principal", ...args], { from: "user" });
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith(EXIT)) throw err;
      exited = true;
      const match = err.message.match(/^__principal_exit__:(\d+)$/);
      code = match ? Number(match[1]) : null;
    }
    return { exited, code, errors: errors.join("\n"), logs: logs.join("\n"), calls };
  } finally {
    globalThis.fetch = oldFetch;
    process.exit = oldExit;
    console.error = oldError;
    console.log = oldLog;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

/** A confirmed 200 body for a status command. */
function okBody(id: string, status: string) {
  return Response.json({
    op: "status",
    update_hashes: [id],
    skipped_hashes: [],
    stored: { id, status, updatedAt: "2026-12-20T12:00:00.000Z" },
  });
}

const remoteArgs = (verb: string) => [verb, "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];

beforeEach(() => {
  resetCommandInstanceGuards();
  simulateProvableInstances();
  fakePair();
});

describe("principal disable/enable remote instance (#2114, slice 2a)", () => {
  for (const [verb, status, word] of [["disable", "deactivated", "deactivated"], ["enable", "active", "activated"]] as const) {
    test(`${verb}: one command POST to the served origin, port preserved`, async () => {
      const result = await invoke([verb, "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"], () => okBody("alice", status), {
        FLAIR_URL: "https://wrong.example",
        FLAIR_TARGET: SINK,
        FLAIR_OPS_TARGET: SINK,
        FLAIR_ADMIN_PASS: "local-secret",
      });
      expect(result.exited).toBe(false);
      expect(result.logs).toContain(`Principal 'alice' ${word}`);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].url).toBe(REMOTE_POST);
      expect(result.calls[0].body).toEqual({ op: "status", id: "alice", status });
      expect(new Headers(result.calls[0].init.headers).get("authorization")).toBe(
        `Basic ${Buffer.from("admin:target-pass-2114").toString("base64")}`,
      );
      expect(result.calls[0].init.redirect).toBe("manual");
      expect(result.calls[0].init.signal).toBeInstanceOf(AbortSignal);
    });
  }

  test("FLAIR_URL supplies the instance when --instance is absent", async () => {
    const result = await invoke(["disable", "alice", "--admin-pass", "target-pass-2114"], () => okBody("alice", "deactivated"), {
      FLAIR_URL: REMOTE_INSTANCE,
      FLAIR_OPS_TARGET: SINK,
    });
    expect(result.exited).toBe(false);
    expect(result.calls.map((call) => call.url)).toEqual([REMOTE_POST]);
  });

  test("empty explicit --instance refuses before any request", async () => {
    const result = await invoke(["disable", "alice", "--instance", "", "--admin-pass", "pass"], () => okBody("alice", "deactivated"), {
      FLAIR_URL: REMOTE_INSTANCE,
    });
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("--instance is empty");
    expect(result.calls).toHaveLength(0);
  });

  test("a remote credential must be explicit even when a local password exists", async () => {
    const result = await invoke(["enable", "alice", "--instance", REMOTE_INSTANCE], () => okBody("alice", "active"), {
      FLAIR_ADMIN_PASS: "local-secret",
      FLAIR_OPS_TARGET: SINK,
    });
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("--admin-pass");
    expect(result.calls).toHaveLength(0);
  });

  test("a typed agent_not_found is a refusal, never the untyped fallback", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "agent_not_found" }, { status: 404 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("no principal alice");
    expect(result.errors).not.toContain("older than this CLI");
    expect(result.calls).toHaveLength(1);
  });

  for (const [label, answer] of [
    ["a 502", () => new Response("bad gateway", { status: 502 })],
    ["a redirect", () => new Response(null, { status: 307, headers: { Location: SINK } })],
    ["a timeout", () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }],
  ] as const) {
    test(`${label} fails closed with no fallback and no success line`, async () => {
      const result = await invoke(remoteArgs("disable"), answer);
      expect(result.exited).toBe(true);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain("deactivated");
      expect(result.errors).not.toContain("older than this CLI");
      expect(result.calls).toHaveLength(1);
    });
  }

  for (const [label, body] of [
    ["a body with no acknowledgement", { op: "status", update_hashes: [], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a coerced acknowledgement", { op: "status", update_hashes: [42], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a skipped id", { op: "status", update_hashes: ["alice"], skipped_hashes: ["alice"], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a different stored status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "active", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a different stored id", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "mallory", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a missing timestamp", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated" } }],
    ["a different op", { op: "promote", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
  ] as const) {
    test(`a 200 with ${label} never reports success`, async () => {
      const result = await invoke(remoteArgs("disable"), () => Response.json(body));
      expect(result.exited).toBe(true);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain("Principal");
      expect(result.errors).toContain("without a confirmed stored status");
    });
  }
});

describe("disable's one-time fallback for a server without the route (R3)", () => {
  /** An untyped 404, then the operations-API read, update and read-back. */
  function legacyAnswer(fail?: "wrong-status" | "unconfirmed") {
    let reads = 0;
    return (call: Call): Response => {
      if (call.url === REMOTE_POST) return new Response("<html>not found</html>", { status: 404 });
      if (call.body.operation === "update") {
        return Response.json(fail === "unconfirmed"
          ? { update_hashes: [], skipped_hashes: ["alice"] }
          : { update_hashes: ["alice"], skipped_hashes: [] });
      }
      reads++;
      const status = reads === 1 ? "active" : fail === "wrong-status" ? "active" : "deactivated";
      return Response.json([{ id: "alice", status }]);
    };
  }

  test("an untyped 404 writes once, warns once and exits 0 on a deactivated read-back", async () => {
    const result = await invoke(remoteArgs("disable"), legacyAnswer());
    expect(result.code).toBe(0);
    expect(result.calls.map((call) => call.url)).toEqual([REMOTE_POST, REMOTE_OPS, REMOTE_OPS, REMOTE_OPS]);
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update", "search_by_value"]);
    expect(result.calls[2].body.records[0]).toMatchObject({ id: "alice", status: "deactivated" });
    expect(result.errors).toContain(
      `warning: ${REMOTE_INSTANCE} has no AgentAdminMutation route (older than this CLI); the deactivation was written without the server's Agent write lock`,
    );
    expect(result.errors.match(/older than this CLI/g)).toHaveLength(1);
    expect(result.logs).not.toContain("Principal");
  });

  test("an untyped 405 takes the same one-time fallback", async () => {
    const ops = legacyAnswer();
    const result = await invoke(remoteArgs("disable"), (call) =>
      call.url === REMOTE_POST ? new Response("", { status: 405 }) : ops(call));
    expect(result.code).toBe(0);
    expect(result.errors).toContain("older than this CLI");
    expect(result.calls).toHaveLength(4);
  });

  test("a read-back that is not deactivated exits 1 and prints no success banner", async () => {
    const result = await invoke(remoteArgs("disable"), legacyAnswer("wrong-status"));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.logs).not.toContain("Principal");
    expect(result.errors).toContain("did not confirm principal 'alice' is deactivated");
  });

  test("an unconfirmed update exits 1 without a second write", async () => {
    const result = await invoke(remoteArgs("disable"), legacyAnswer("unconfirmed"));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.calls.filter((call) => call.body.operation === "update")).toHaveLength(1);
    expect(result.logs).not.toContain("Principal");
  });

  test("enable never falls back on an untyped 404", async () => {
    const result = await invoke(remoteArgs("enable"), () => new Response("not found", { status: 404 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(1);
    expect(result.errors).not.toContain("older than this CLI");
    expect(result.errors).toContain("will not enable a principal without it");
  });
});

describe("the local path proves one instance before the command", () => {
  const localArgs = (verb: string) => [verb, "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"];

  const configAnswer = (call: Call): Response => {
    expect(call.url).toBe(`http://127.0.0.1:${LOCAL_OPS_PORT}/`);
    expect(call.body.operation).toBe("get_configuration");
    return Response.json({
      http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` },
      operationsApi: { network: { port: LOCAL_OPS_PORT } },
    });
  };

  test("a proven pair posts to the served HTTP port", async () => {
    const result = await invoke(localArgs("disable"), (call) =>
      call.body.operation === "get_configuration" ? configAnswer(call) : okBody("alice", "deactivated"));
    expect(result.exited).toBe(false);
    expect(result.calls.map((call) => call.url)).toEqual([
      `http://127.0.0.1:${LOCAL_OPS_PORT}/`,
      `http://127.0.0.1:${LOCAL_HTTP_PORT}/AgentAdminMutation`,
    ]);
    expect(result.calls[1].body).toEqual({ op: "status", id: "alice", status: "deactivated" });
    expect(result.logs).toContain("Principal 'alice' deactivated");
  });

  test("an unproven pair refuses before any command", async () => {
    setInstancePairOsReadsForTests({ listeners: () => ({ kind: "unavailable", reason: "no table", remedy: "run on the host" }) });
    const result = await invoke(localArgs("enable"), () => okBody("alice", "active"));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("could not prove");
    expect(result.calls).toHaveLength(0);
  });
});

describe("refusal hygiene", () => {
  test("a 401 on enable prints the self-lockout remedy (R6)", async () => {
    const result = await invoke(remoteArgs("enable"), () => Response.json({ error: "authentication required" }, { status: 401 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("a deactivated principal cannot re-enable itself");
    expect(result.errors).toContain("another administrator");
  });

  test("write_outcome_unknown prints the recheck remedy and never a success line", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json(
      { error: "write_outcome_unknown", remedy: "read the principal's state, then run `flair principal recheck <id>`" },
      { status: 503 },
    ));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.logs).not.toContain("Principal");
    expect(result.errors).toContain("flair principal recheck");
  });

  test("a refusal body's text is never echoed", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "secret-response-token" }, { status: 400 }));
    expect(result.exited).toBe(true);
    expect(result.errors).not.toContain("secret-response-token");
    expect(result.errors).toContain("HTTP 400");
  });
});
