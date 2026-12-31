/**
 * Remote principal commands with injected fetch, plus a live redirect case.
 * The typed outcome table checks recovery for the selected instance.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/principal.ts";
import { principalCommandFor, recoveryHint } from "../../src/lib/agent-creation.ts";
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
  options: { realFetch?: boolean } = {},
): Promise<RunResult> {
  const oldFetch = globalThis.fetch;
  const oldExit = process.exit;
  const oldExitCode = process.exitCode;
  const oldError = console.error;
  const oldLog = console.log;
  const oldEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const errors: string[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  try {
    for (const key of ENV_KEYS) process.env[key] = env[key] ?? "";
    // The command sets `process.exitCode` and returns; `process.exit` is still
    // trapped, so a direct exit stops the command instead of the test process.
    process.exitCode = 0;
    process.exit = ((code?: number) => { throw new Error(`${EXIT}:${code}`); }) as typeof process.exit;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(" ")); };
    console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
    if (!options.realFetch) {
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) };
        calls.push(call);
        return answer(call, calls.length - 1);
      }) as typeof fetch;
    }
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
    const exitCode = exited ? code : (typeof process.exitCode === "number" ? process.exitCode : null);
    return { exited: exited || (exitCode ?? 0) !== 0, code: exitCode, errors: errors.join("\n"), logs: logs.join("\n"), calls };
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
      expect(result.calls[0].init.method).toBe("POST");
      expect(result.calls[0].body).toEqual({ op: "status", id: "alice", status });
      expect(new Headers(result.calls[0].init.headers).get("authorization")).toBe(
        `Basic ${Buffer.from("admin:target-pass-2114").toString("base64")}`,
      );
      expect(result.calls[0].init.redirect).toBe("manual");
      expect(result.calls[0].init.signal).toBeInstanceOf(AbortSignal);
    });
  }

  for (const verb of ["enable", "disable", "recheck"]) {
    for (const target of ["http:/flair.example:19926", "https:/flair.example:19926"]) {
      test(`${verb}: malformed prefix in ${target} refuses before sending`, async () => {
        const result = await invoke([verb, "alice", "--instance", target, "--admin-pass", "pass"], () =>
          verb === "recheck"
            ? Response.json({ op: "recheck", stored: { id: "alice" }, fence_cleared: false })
            : okBody("alice", verb === "enable" ? "active" : "deactivated"));
        expect(result.code).toBe(1);
        expect(result.calls).toHaveLength(0);
        expect(result.logs).toBe("");
        expect(result.errors.trim()).toBe(
          "Error: invalid --instance target <unparseable URL>. Pass a valid http(s) Flair instance URL and check its operations API address.",
        );
      });
    }
  }

  for (const verb of ["enable", "disable", "recheck"]) {
    const answer = () => verb === "recheck"
      ? Response.json({ op: "recheck", stored: { id: "alice" }, fence_cleared: false })
      : okBody("alice", verb === "enable" ? "active" : "deactivated");
    const marker = "synthetic-pass-3511";
    for (const [label, target] of [
      ["stacked HTTPS prefixes", "https://https://flair.example:19926"],
      ["stacked HTTP prefixes", "http://http://flair.example:19926"],
      ["stacked target without repeating it", `https://https://user:${marker}@flair.example:19926`],
      ["stacked target with user info", `https://outer:pass@https://user:${marker}@flair.example:19926`],
      ["hostname http", "https://http"],
      ["hostname https", "https://https:19926"],
      ["hostname http.", "https://http.:19926"],
      ["hostname https.", "https://https.:19926"],
      ["hostname https..", "https://https..:19926"],
      ["second delimiter in the query", "https://flair.example:19926/?next=https://other.example/"],
      ["leading control characters", "\u0001\u0001\u0001https://flair.example"],
    ]) {
      for (const source of ["--instance", "FLAIR_URL"]) {
        test(`${verb}: refuses ${label} via ${source} before sending an admin request`, async () => {
          const args = [verb, "alice", "--admin-pass", "pass"];
          if (source === "--instance") args.push("--instance", target);
          const result = await invoke(args, answer, source === "FLAIR_URL" ? { FLAIR_URL: target } : {});
          expect(result.code).toBe(1);
          expect(result.calls).toHaveLength(0);
          expect(result.logs).not.toContain(marker);
          expect(result.errors).not.toContain(marker);
          expect(result.logs).toBe("");
          expect(result.errors).toBe(
            "Error: invalid --instance target. Pass http://host:port or https://host:port. Remote hosts require HTTPS. " +
              "The hostname cannot be http or https. Remove any second ://.",
          );
        });
      }
    }
    for (const target of [
      "https://flair.example:bad/?next=https://other.example/",
      "ftp://flair.example/?next=https://other.example/",
      "ftp://https",
    ]) {
      for (const source of ["--instance", "FLAIR_URL"]) {
        test(`${verb}: ${target} via ${source} gets the general refusal`, async () => {
          const args = [verb, "alice", "--admin-pass", "pass"];
          if (source === "--instance") args.push("--instance", target);
          const result = await invoke(args, answer, source === "FLAIR_URL" ? { FLAIR_URL: target } : {});
          expect(result.code).toBe(1);
          expect(result.calls).toHaveLength(0);
          expect(result.logs).toBe("");
          expect(result.errors).toBe(
            "Error: invalid --instance target <unparseable URL>. Pass a valid http(s) Flair instance URL and check its operations API address.",
          );
        });
      }
    }
    const targets = verb === "disable"
      ? [REMOTE_INSTANCE, "https://https.example.com:19926", "https://http.example.com:19926"]
      : [REMOTE_INSTANCE];
    for (const target of targets) {
      test(`${verb}: accepts ${target}`, async () => {
        const result = await invoke([verb, "alice", "--instance", target, "--admin-pass", "target-pass-2114"], answer);
        expect(result.code).toBe(0);
        expect(result.calls).toHaveLength(1);
      });
    }
  }

  test("disable accepts a scheme-less host with or without a port", async () => {
    for (const target of [REMOTE_HOST, `${REMOTE_HOST}:19926`]) {
      const result = await invoke(["disable", "alice", "--instance", target, "--admin-pass", "pass"], () => okBody("alice", "deactivated"));
      expect(result.code).toBe(0);
      expect(result.calls.map((call) => call.url)).toEqual([`https://${target}/AgentAdminMutation`]);
    }
  });

  test("disable uses FLAIR_URL without target flags", async () => {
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
    expect(result.errors).toContain("omit --instance and pass --ops-port when FLAIR_URL is set");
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
    expect(result.errors).not.toContain("warning:");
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
      expect(result.errors).not.toContain("warning:");
      expect(result.calls).toHaveLength(1);
    });
  }

  for (const [label, body] of [
    ["a body with no acknowledgement", { op: "status", update_hashes: [], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a non-string acknowledgement", { op: "status", update_hashes: [42], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a skipped id", { op: "status", update_hashes: ["alice"], skipped_hashes: ["alice"], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a different stored status", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "active", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a different stored id", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "mallory", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a missing timestamp", { op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated" } }],
    ["a different op", { op: "promote", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
    ["a contradictory error envelope", { op: "status", error: "failed", update_hashes: ["alice"], skipped_hashes: [], stored: { id: "alice", status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z" } }],
  ] as const) {
    test(`a 200 with ${label} never reports success`, async () => {
      const result = await invoke(remoteArgs("disable"), () => Response.json(body));
      expect(result.exited).toBe(true);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain("Principal");
      expect(result.errors).toContain("outcome not confirmed");
      expect(result.errors).toContain("malformed success response");
    });
  }
});

describe("disable's fallback after an untyped 404/405 (R3, B4, B12)", () => {
  const warnLine = (status: number, outcome: string) =>
    `warning: ${REMOTE_INSTANCE} answered the AgentAdminMutation command with an untyped HTTP ${status}; ` +
    `fell back to the operations API without the server's Agent write lock: ${outcome}`;
  const warningCount = (errors: string) => errors.split("\n").filter((line) => line.startsWith("warning:")).length;
  const UNTYPED_404 = () => new Response("<html>not found</html>", { status: 404 });

  /** An untyped 404, then the operations-API read, update and read-back. */
  function legacyAnswer(fail?: "wrong-status" | "unconfirmed") {
    let reads = 0;
    return (call: Call): Response => {
      if (call.url === REMOTE_POST) return UNTYPED_404();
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
    expect(warningCount(result.errors), result.errors).toBe(1);
    expect(result.errors).toContain(warnLine(404, "deactivation written and confirmed"));
    expect(result.calls.map((call) => call.url)).toEqual([REMOTE_POST, REMOTE_OPS, REMOTE_OPS, REMOTE_OPS]);
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update", "search_by_value"]);
    expect(result.calls[2].body.records[0]).toMatchObject({ id: "alice", status: "deactivated" });
    expect(result.logs).not.toContain("Principal");
    for (const call of result.calls.slice(1)) {
      expect(call.init.redirect, "each operations request refuses to follow a redirect").toBe("manual");
      expect(call.init.signal, "each operations request carries an AbortSignal").toBeInstanceOf(AbortSignal);
    }
  });

  test("a fragment does not change the command or fallback destinations", async () => {
    const result = await invoke(["disable", "alice", "--instance", `${REMOTE_INSTANCE}/#anchor`, "--admin-pass", "pass"], legacyAnswer());
    expect(result.code).toBe(0);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.calls.map((call) => call.url)).toEqual([REMOTE_POST, REMOTE_OPS, REMOTE_OPS, REMOTE_OPS]);
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update", "search_by_value"]);
  });

  test("an untyped 405 confirms deactivation after four requests", async () => {
    const ops = legacyAnswer();
    const result = await invoke(remoteArgs("disable"), (call) =>
      call.url === REMOTE_POST ? new Response("", { status: 405 }) : ops(call));
    expect(result.code).toBe(0);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.errors).toContain(warnLine(405, "deactivation written and confirmed"));
    expect(result.calls).toHaveLength(4);
  });

  test("a scheme-less target whose query is a URL with userinfo is refused before any request", async () => {
    const result = await invoke(["disable", "alice", "--instance", `user:pass@${REMOTE_HOST}:19926/?next=http://user:other@elsewhere.example/`, "--admin-pass", "other"], legacyAnswer());
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("invalid --instance target");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("other@");
    expect(result.errors).not.toContain("elsewhere.example");
    expect(result.calls).toHaveLength(0);
  });

  test("a scheme-less target with userinfo is refused before any request", async () => {
    const result = await invoke(["disable", "alice", "--instance", `user:pass@${REMOTE_HOST}:19926/?token=topsecret`, "--admin-pass", "other"], legacyAnswer());
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("invalid --instance target");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("pass@");
    expect(result.errors).not.toContain("topsecret");
    expect(result.calls).toHaveLength(0);
    expect(warningCount(result.errors)).toBe(0);
  });

  test("an absent pre-read warns once and attempts no update", async () => {
    const result = await invoke(remoteArgs("disable"), (call) =>
      call.url === REMOTE_POST ? UNTYPED_404() : Response.json([]));
    expect(result.code).toBe(1);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.errors).toContain(warnLine(404, "no update attempted (lookup failed)"));
    expect(result.errors).toContain("no principal alice");
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value"]);
  });

  test("a wrong-id pre-read warns once and attempts no update", async () => {
    const result = await invoke(remoteArgs("disable"), (call) =>
      call.url === REMOTE_POST ? UNTYPED_404() : Response.json([{ id: "mallory", status: "active" }]));
    expect(result.code).toBe(1);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.errors).toContain(warnLine(404, "no update attempted (lookup failed)"));
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value"]);
  });

  for (const [label, update] of [
    ["an empty body", () => new Response("", { status: 200 })],
    ["an empty result", () => new Response("[]", { status: 200 })],
    ["an error payload", () => new Response('{"error":"secret-response-token"}', { status: 200 })],
    ["a 401", () => new Response('{"error":"secret-response-token"}', { status: 401 })],
    ["a redirect", () => new Response(null, { status: 307, headers: { Location: SINK } })],
    ["a transport failure", () => { throw Object.assign(new Error("boom"), { cause: { code: "ECONNRESET" } }); }],
    ["a skipped acknowledgement", () => Response.json({ update_hashes: [], skipped_hashes: ["alice"] })],
    ["a wrong-id acknowledgement", () => Response.json({ update_hashes: ["mallory"], skipped_hashes: [] })],
  ] as const) {
    test(`${label} from the update warns once, attempts the update once and performs no read-back`, async () => {
      let updates = 0;
      const result = await invoke(remoteArgs("disable"), (call) => {
        if (call.url === REMOTE_POST) return UNTYPED_404();
        if (call.body.operation === "update") { updates++; return update(); }
        return Response.json([{ id: "alice", status: "active" }]);
      });
      expect(updates).toBe(1);
      expect(result.code).toBe(1);
      expect(warningCount(result.errors), result.errors).toBe(1);
      expect(result.errors).toContain(warnLine(404, "write attempted, not confirmed"));
      expect(result.errors).not.toContain("secret-response-token");
      expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update"]);
      expect(result.calls.every((call) => call.url === REMOTE_POST || call.url === REMOTE_OPS), "the credential only went to the named targets").toBe(true);
      expect(result.logs).toBe("");
    });
  }

  for (const [label, readBack] of [
    ["an absent", () => Response.json([])],
    ["a wrong-id", () => Response.json([{ id: "mallory", status: "deactivated" }])],
    ["an unreadable", () => Response.json({ error: "secret-response-token" })],
    ["a missing status", () => Response.json([{ id: "alice" }])],
    ["a null status", () => Response.json([{ id: "alice", status: null }])],
    ["an unrecognized status", () => Response.json([{ id: "alice", status: "pending" }])],
    ["a failed request", () => { throw new Error("boom"); }],
    ["a duplicated-row", () => Response.json([{ id: "alice", status: "deactivated" }, { id: "alice", status: "deactivated" }])],
    ["an HTTP 500 deactivated-row", () => new Response(JSON.stringify([{ id: "alice", status: "deactivated" }]), { status: 500 })],
  ] as const) {
    test(`${label} read-back is unverified: one warning, no stored-status claim`, async () => {
      let reads = 0;
      const result = await invoke(remoteArgs("disable"), (call) => {
        if (call.url === REMOTE_POST) return UNTYPED_404();
        if (call.body.operation === "update") return Response.json({ update_hashes: ["alice"], skipped_hashes: [] });
        reads++;
        return reads === 1 ? Response.json([{ id: "alice", status: "active" }]) : readBack();
      });
      expect(result.code).toBe(1);
      expect(warningCount(result.errors), result.errors).toBe(1);
      expect(result.errors).toContain(warnLine(404, "write attempted, not confirmed"));
      expect(result.errors).not.toContain("stored status is");
      expect(result.errors).not.toContain("secret-response-token");
      expect(result.logs).toBe("");
    });
  }

  for (const [label, before] of [
    ["an omitted stored status", () => Response.json([{ id: "alice" }])],
    ["an explicit null stored status", () => Response.json([{ id: "alice", status: null }])],
  ] as const) {
    test(`a legacy row with ${label} is deactivated by the fallback`, async () => {
      let reads = 0;
      const result = await invoke(remoteArgs("disable"), (call) => {
        if (call.url === REMOTE_POST) return UNTYPED_404();
        if (call.body.operation === "update") return Response.json({ update_hashes: ["alice"], skipped_hashes: [] });
        reads++;
        return reads === 1 ? before() : Response.json([{ id: "alice", status: "deactivated" }]);
      });
      expect(result.code, result.errors).toBe(0);
      expect(warningCount(result.errors)).toBe(1);
      expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update", "search_by_value"]);
      expect(result.calls[2].body.records[0]).toMatchObject({ id: "alice", status: "deactivated" });
    });
  }

  for (const [label, preRead] of [
    ["a malformed stored status", () => Response.json([{ id: "alice", status: 7 }])],
    ["an unrecognized stored status", () => Response.json([{ id: "alice", status: "pending" }])],
    ["a duplicated matching row", () => Response.json([{ id: "alice", status: "active" }, { id: "alice", status: "active" }])],
  ] as const) {
    test(`${label} is fail-closed: one warning and no update`, async () => {
      const result = await invoke(remoteArgs("disable"), (call) =>
        call.url === REMOTE_POST ? UNTYPED_404() : preRead());
      expect(result.code).toBe(1);
      expect(warningCount(result.errors)).toBe(1);
      expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value"]);
    });
  }

  test("a pre-read transport failure warns once and writes nothing", async () => {
    const result = await invoke(remoteArgs("disable"), (call) => {
      if (call.url === REMOTE_POST) return UNTYPED_404();
      throw Object.assign(new Error("boom"), { cause: { code: "ECONNREFUSED" } });
    });
    expect(result.code).toBe(1);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.calls.map((call) => call.url)).toEqual([REMOTE_POST, REMOTE_OPS]);
    expect(result.calls.some((call) => call.body.operation === "update")).toBe(false);
  });

  for (const [label, update] of [
    ["an error-free 500 whose body is a valid acknowledgement", () => new Response(JSON.stringify({ update_hashes: ["alice"], skipped_hashes: [] }), { status: 500 })],
    ["an acknowledgement of this id that is also skipped", () => Response.json({ update_hashes: ["alice"], skipped_hashes: ["alice"] })],
    ["an extra acknowledged id", () => Response.json({ update_hashes: ["alice", "bob"], skipped_hashes: [] })],
    ["a nested acknowledged id", () => Response.json({ update_hashes: [["alice"]], skipped_hashes: [] })],
    ["a null error beside a valid acknowledgement", () => Response.json({ update_hashes: ["alice"], skipped_hashes: [], error: null })],
  ] as const) {
    test(`${label} is not a confirmation: one warning and no read-back`, async () => {
      let reads = 0;
      const result = await invoke(remoteArgs("disable"), (call) => {
        if (call.url === REMOTE_POST) return UNTYPED_404();
        if (call.body.operation === "update") return update();
        reads++;
        return Response.json([{ id: "alice", status: "active" }]);
      });
      expect(result.code).toBe(1);
      expect(warningCount(result.errors), result.errors).toBe(1);
      expect(result.errors).toContain(warnLine(404, "write attempted, not confirmed"));
      expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update"]);
    });
  }

  test("an acknowledgement element whose string conversion throws is a refusal, not an exception", async () => {
    let reads = 0;
    const result = await invoke(remoteArgs("disable"), (call) => {
      if (call.url === REMOTE_POST) return UNTYPED_404();
      if (call.body.operation === "update") {
        return {
          status: 200,
          json: async () => ({ update_hashes: [Object.create(null)], skipped_hashes: [] }),
        } as unknown as Response;
      }
      reads++;
      return Response.json([{ id: "alice", status: "active" }]);
    });
    expect(reads).toBe(1);
    expect(result.code).toBe(1);
    expect(warningCount(result.errors), result.errors).toBe(1);
    expect(result.errors).toContain(warnLine(404, "write attempted, not confirmed"));
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value", "update"]);
  });

  test("a read-back that is still active warns once and prints the stored status", async () => {
    const result = await invoke(remoteArgs("disable"), legacyAnswer("wrong-status"));
    expect(result.code).toBe(1);
    expect(warningCount(result.errors)).toBe(1);
    expect(result.errors).toContain(warnLine(404, "write attempted, not confirmed"));
    expect(result.errors).toContain("stored status is active");
    expect(result.logs).not.toContain("Principal");
  });

  for (const status of [404, 405]) {
    test(`enable never falls back on an untyped ${status} and names the upgrade`, async () => {
      const result = await invoke(remoteArgs("enable"), () => new Response("not found", { status }));
      expect(result.exited).toBe(true);
      expect(result.code).toBe(1);
      expect(result.calls).toHaveLength(1);
      expect(warningCount(result.errors)).toBe(0);
      expect(result.logs).toBe("");
      expect(result.errors).toBe(
        `Error: ${REMOTE_INSTANCE} answered the AgentAdminMutation command with an untyped HTTP ${status}, and this CLI ` +
          "enables a principal only through that command. Upgrade the instance if it does not serve the command, then retry; " +
          "check the principal's status first.",
      );
    });
  }
});

describe("exact-success discrimination (B10)", () => {
  const stored = (id: string, over: Record<string, unknown> = {}) => ({ id, status: "deactivated", updatedAt: "2026-12-20T12:00:00.000Z", ...over });

  test("a numeric acknowledgement of a numeric-looking string id is refused", async () => {
    const args = ["disable", "42", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
    const result = await invoke(args, () => Response.json({ op: "status", update_hashes: [42], skipped_hashes: [], stored: stored("42") }));
    expect(result.exited).toBe(true);
    expect(result.logs).not.toContain("Principal");
  });

  test("duplicate ids and an additional id are refused", async () => {
    const args = ["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
    for (const hashes of [["alice", "alice"], ["alice", "bob"]]) {
      const result = await invoke(args, () => Response.json({ op: "status", update_hashes: hashes, skipped_hashes: [], stored: stored("alice") }));
      expect(result.exited, JSON.stringify(hashes)).toBe(true);
      expect(result.logs).not.toContain("Principal");
    }
  });

  test("a missing skipped array and a skipped different id are refused", async () => {
    const args = ["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
    for (const body of [
      { op: "status", update_hashes: ["alice"], stored: stored("alice") },
      { op: "status", update_hashes: ["alice"], skipped_hashes: ["bob"], stored: stored("alice") },
    ]) {
      const result = await invoke(args, () => Response.json(body));
      expect(result.exited).toBe(true);
      expect(result.logs).not.toContain("Principal");
    }
  });

  test("a nonempty but unparseable timestamp is refused", async () => {
    const args = ["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
    const result = await invoke(args, () => Response.json({ op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: stored("alice", { updatedAt: "not-a-date" }) }));
    expect(result.exited).toBe(true);
    expect(result.logs).not.toContain("Principal");
  });

  test("a valid acknowledgement returned with 201 is refused", async () => {
    const args = ["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
    const result = await invoke(args, () => Response.json({ op: "status", update_hashes: ["alice"], skipped_hashes: [], stored: stored("alice") }, { status: 201 }));
    expect(result.exited).toBe(true);
    expect(result.logs).not.toContain("Principal");
  });
});

describe("target and credential handling (restored from #2114)", () => {
  test("empty explicit remote password never falls back to the local env password", async () => {
    const result = await invoke(["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", ""], () => okBody("alice", "deactivated"), {
      FLAIR_ADMIN_PASS: "local-secret",
    });
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("--admin-pass");
    expect(result.calls).toHaveLength(0);
  });

  test("unparseable target reports a target-specific remedy without printing supplied URL text", async () => {
    const result = await invoke(["disable", "alice", "--instance", "http://%bad/path-secret", "--admin-pass", "pass"], () => okBody("alice", "deactivated"));
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("invalid --instance target");
    expect(result.errors).toContain("operations API address");
    expect(result.errors).toContain("<unparseable URL>");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("path-secret");
    expect(result.calls).toHaveLength(0);
  });

  test("a parseable URL containing userinfo is refused without printing either secret", async () => {
    const result = await invoke(["disable", "alice", "--instance", `http://user:pass@${REMOTE_HOST}:19926/?token=topsecret`, "--admin-pass", "pass"], () => okBody("alice", "deactivated"));
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("invalid --instance target");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("user:pass");
    expect(result.errors).not.toContain("topsecret");
    expect(result.calls).toHaveLength(0);
  });

  test("an unreachable target reports a connection failure at the requested origin", async () => {
    const result = await invoke(["disable", "alice", "--instance", `${REMOTE_INSTANCE}/?token=topsecret`, "--admin-pass", "pass"], () => {
      const err = new Error("raw fetch topsecret user:pass");
      Object.assign(err, { cause: { code: "ECONNREFUSED" } });
      throw err;
    });
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).toContain("connection failed");
    expect(result.errors).toContain(`on ${REMOTE_INSTANCE} (connection failed)`);
    expect(result.errors).not.toContain("topsecret");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("user:pass");
    // The one request this run made was the mutation, at the target's origin.
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].url).toBe(REMOTE_POST);
  });

  test("a destination the guard refuses is reported as not sent, never as a connection failure", async () => {
    const result = await invoke(["disable", "alice", "--instance", "http://127.77.21.13", "--admin-pass", "pass"], () => Response.json({}));
    expect(result.exited).toBe(true);
    expect(result.calls).toHaveLength(0);
    expect(result.errors).toBe(
      "Error: disable for alice on http://127.77.21.13 was refused before sending: " +
        "the destination guard refused the command request before transmitting it.",
    );
    expect(result.errors).not.toContain("connection failed");
  });

  test("target that never answers times out with a remedy", async () => {
    const started = Date.now();
    const result = await invoke(remoteArgs("disable"), (call) => new Promise<Response>((_resolve, reject) => {
      const signal = call.init.signal as AbortSignal | undefined;
      // The signal aborts with a TimeoutError reason. The listener rejects
      // the promise with that reason.
      if (signal) signal.addEventListener("abort", () => reject(signal.reason));
    }));
    expect(result.exited).toBe(true);
    expect(Date.now() - started).toBeLessThan(18_000);
    expect(result.errors).toContain("timeout");
    expect(result.errors).toContain("flair principal recheck --instance https://flair-remote.example:19926 --admin-user admin --admin-pass-file '<path>' -- alice");
    expect(result.logs).not.toContain("deactivated");
  }, 25_000);
});

describe("fallback boundaries and refusal dispatch (B3, B5)", () => {
  const brokenBody = (status: number) => new Response(new ReadableStream({
    start(controller) { controller.error(new Error("mid-body abort")); },
  }), { status });
  const warningCount = (errors: string) => errors.split("\n").filter((line) => line.startsWith("warning:")).length;

  for (const status of [200, 404, 405]) {
    test(`a ${status} whose body read aborts never falls back`, async () => {
      const result = await invoke(remoteArgs("disable"), () => brokenBody(status));
      expect(result.exited).toBe(true);
      expect(result.calls).toHaveLength(1);
      expect(warningCount(result.errors)).toBe(0);
      expect(result.errors).toContain("outcome not confirmed");
      expect(result.errors).toContain(status === 200 ? "(malformed success response)" : "(connection failed)");
      expect(result.logs).not.toContain("deactivated");
    });
  }

  for (const value of [null, 5, true, {}, ""]) {
    test(`a 404 with a malformed error value (${JSON.stringify(value)}) refuses without fallback`, async () => {
      const args = ["disable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"];
      const result = await invoke(args, () => Response.json({ error: value }, { status: 404 }));
      expect(result.exited).toBe(true);
      expect(result.calls).toHaveLength(1);
      expect(warningCount(result.errors)).toBe(0);
      expect(result.errors).toContain("HTTP 404, unrecognized code");
      expect(result.logs).not.toContain("deactivated");
    });
  }

  test("a 503 carrying agent_not_found is not reported as absence", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "agent_not_found" }, { status: 503 }));
    expect(result.exited).toBe(true);
    expect(result.errors).not.toContain("no principal alice");
    expect(result.errors).toContain("HTTP 503 agent_not_found");
    expect(result.errors).toContain("outcome not confirmed");
  });

  test("a 503 carrying authentication required is not reported as 401", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "authentication required" }, { status: 503 }));
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("HTTP 503 authentication required");
    expect(result.errors).not.toContain("401");
  });

  test("an untyped 401 is unconfirmed, not a proven refusal", async () => {
    const result = await invoke(remoteArgs("enable"), () => new Response("nope", { status: 401 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).toContain("HTTP 401, unrecognized code");
    expect(result.errors).not.toContain("A deactivated principal cannot re-enable itself");
  });

  test("a typed 401 authentication required on enable is a proven refusal with the self-lockout remedy", async () => {
    const result = await invoke(remoteArgs("enable"), () => Response.json({ error: "authentication required" }, { status: 401 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain(
      `enable refused for alice on ${REMOTE_INSTANCE}: authentication required; no change was made`,
    );
    expect(result.errors).toContain("A deactivated principal cannot re-enable itself");
    expect(result.errors).toContain("different eligible administrator");
  });

  test("a typed 401 carrying another code is not attributed to the server's refusal", async () => {
    const result = await invoke(remoteArgs("enable"), () => Response.json({ error: "principal_deactivated" }, { status: 401 }));
    expect(result.exited).toBe(true);
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).not.toContain("A deactivated principal cannot re-enable itself");
  });

  // Five mismatched status/code pairs for enable, disable and promote: each is unconfirmed.
  const mismatches: Array<{ label: string; args: string[]; status: number; code: string }> = [];
  for (const [label, args] of [
    ["enable", remoteArgs("enable")],
    ["disable", remoteArgs("disable")],
    ["promote", ["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"]],
  ] as const) {
    for (const pair of [
      { status: 502, code: "agent_busy" },
      { status: 500, code: "stored_row_changed" },
      { status: 500, code: "agent_not_found" },
      { status: 400, code: "authentication required" },
      { status: 404, code: "forbidden" },
    ]) mismatches.push({ label: `${label} ${pair.status} ${pair.code}`, args: [...args], ...pair });
  }

  for (const kase of mismatches) {
    test(`${kase.label} is unconfirmed, never "no change was made"`, async () => {
      const local = kase.args.includes("--ops-port");
      const result = await invoke(kase.args, (call) => {
        if (local && call.body.operation === "get_configuration") {
          return Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } });
        }
        return Response.json({ error: kase.code }, { status: kase.status });
      });
      expect(result.exited, result.errors).toBe(true);
      expect(result.errors).toContain("outcome not confirmed");
      expect(result.errors).toContain(`HTTP ${kase.status} ${kase.code}`);
      expect(result.errors).not.toContain("no change was made");
      expect(result.logs).not.toContain("Principal");
    });
  }

  test("a server-supplied remedy and detail never reach the output", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({
      error: "write_outcome_unknown",
      remedy: "REMEDY-MARKER read the row and run the admin helper",
      detail: "DETAIL-MARKER http://pair-host.internal:9925",
      configuration: "CONFIG-MARKER bind-host",
    }, { status: 503 }));
    expect(result.exited).toBe(true);
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("REMEDY-MARKER");
    expect(result.errors).not.toContain("DETAIL-MARKER");
    expect(result.errors).not.toContain("CONFIG-MARKER");
    expect(result.errors).toContain("HTTP 503 write_outcome_unknown");
    expect(result.errors).toContain("flair principal recheck --instance https://flair-remote.example:19926 --admin-user admin --admin-pass-file '<path>' -- alice");
  });
});

describe("the recheck CLI (B6)", () => {
  const localArgs = ["recheck", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"];
  const configAnswer = () => Response.json({
    http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` },
    operationsApi: { network: { port: LOCAL_OPS_PORT } },
  });
  const recheckAnswer = (body: any) => (call: Call) =>
    call.body.operation === "get_configuration" ? configAnswer() : Response.json(body);

  test("recheck sends ONE recheck command to the served HTTP port, and no status write", async () => {
    const result = await invoke(localArgs, recheckAnswer({ op: "recheck", fence_cleared: true, stored: { id: "alice", status: "active" } }));
    expect(result.exited, result.errors).toBe(false);
    const commands = result.calls.filter((call) => call.url.endsWith("/AgentAdminMutation"));
    expect(commands).toHaveLength(1);
    expect(commands[0].url).toBe(`http://127.0.0.1:${LOCAL_HTTP_PORT}/AgentAdminMutation`);
    expect(commands[0].init.method).toBe("POST");
    expect(commands[0].body).toEqual({ op: "recheck", id: "alice" });
  });

  test("a stored row without updatedAt succeeds and reports the fence verdict", async () => {
    const result = await invoke(localArgs, recheckAnswer({ op: "recheck", fence_cleared: false, stored: { id: "alice", status: "active" } }));
    expect(result.exited).toBe(false);
    expect(result.logs).toContain("fence cleared: no");
    expect(result.logs).toContain("stored status: active");
    const agentWrites = result.calls.filter((call) => call.body.operation === "update" || call.body.operation === "upsert");
    expect(agentWrites).toHaveLength(0);
  });

  test("an unrecognized stored status renders as unspecified", async () => {
    const result = await invoke(localArgs, recheckAnswer({ op: "recheck", fence_cleared: true, stored: { id: "alice", status: "odd" } }));
    expect(result.exited).toBe(false);
    expect(result.logs).toContain("stored status: unspecified");
    expect(result.logs + result.errors).not.toContain("odd");
  });

  test("a contradictory error envelope or a nonboolean verdict is refused", async () => {
    const badError = await invoke(localArgs, recheckAnswer({ op: "recheck", error: "failed", fence_cleared: true, stored: { id: "alice" } }));
    expect(badError.exited).toBe(true);
    expect(badError.errors).toContain("outcome not confirmed");
    expect(badError.logs).not.toContain("recheck complete");
    const badVerdict = await invoke(localArgs, recheckAnswer({ op: "recheck", fence_cleared: "yes", stored: { id: "alice" } }));
    expect(badVerdict.exited).toBe(true);
    expect(badVerdict.logs).not.toContain("recheck complete");
  });

  test("recheck on 503 agent_busy suggests retry or inspection", async () => {
    const result = await invoke(localArgs, (call) =>
      call.body.operation === "get_configuration"
        ? configAnswer()
        : Response.json({ error: "agent_busy" }, { status: 503 }));
    expect(result.exited).toBe(true);
    expect(result.errors).toBe(
      "Error: outcome not confirmed for alice on http://127.0.0.1:41235 (HTTP 503 agent_busy); " +
        "retry the recheck, or inspect the principal on http://127.0.0.1:41235 directly.",
    );
    expect(result.errors).not.toContain("flair principal recheck");
    expect(result.errors).not.toContain("no change was made");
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

  test("a guard refusal after a successful configuration lookup reports the command request as not transmitted", async () => {
    // A proxy variable makes the guard refuse the loopback command POST; the
    // configuration request before it is not guarded and is answered.
    simulateProvableInstances("127.0.0.1", { HTTP_PROXY: "http://proxy.example:3128" });
    const result = await invoke(localArgs("disable"), (call) =>
      call.body.operation === "get_configuration" ? configAnswer(call) : okBody("alice", "deactivated"));
    expect(result.code).toBe(1);
    expect(result.logs).toBe("");
    expect(result.calls.map((call) => call.url)).toEqual([`http://127.0.0.1:${LOCAL_OPS_PORT}/`]);
    expect(result.errors).toBe(
      `Error: disable for alice on http://127.0.0.1:${LOCAL_HTTP_PORT} was refused before sending: ` +
        "the destination guard refused the command request before transmitting it.",
    );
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
  test("a typed 401 authentication required on enable prints the self-lockout remedy (R6)", async () => {
    const result = await invoke(remoteArgs("enable"), () => Response.json({ error: "authentication required" }, { status: 401 }));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("A deactivated principal cannot re-enable itself");
    expect(result.errors).toContain("different eligible administrator");
  });

  test("write_outcome_unknown is unconfirmed, never a proven refusal, and echoes no remedy", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json(
      { error: "write_outcome_unknown", remedy: "REMEDY-MARKER read the principal's state" },
      { status: 503 },
    ));
    expect(result.exited).toBe(true);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).not.toContain("no change was made");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("REMEDY-MARKER");
    expect(result.errors).toContain("flair principal recheck --instance https://flair-remote.example:19926 --admin-user admin --admin-pass-file '<path>' -- alice");
  });

  test("a release failure after a committed write is unconfirmed, never a no-write claim", async () => {
    // The server answers this after the deactivation committed and the lock
    // release threw; the row may have changed, so the CLI must not claim
    // otherwise.
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "agent_write_unavailable" }, { status: 503 }));
    expect(result.code).toBe(1);
    expect(result.logs).not.toContain("Principal");
    expect(result.errors).toContain("outcome not confirmed");
    expect(result.errors).not.toContain("no change was made");
    expect(result.errors).toContain("flair principal recheck --instance");
  });

  test("an unrecognized refusal code is not echoed", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "secret-response-token" }, { status: 400 }));
    expect(result.exited).toBe(true);
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("secret-response-token");
    expect(result.errors).toContain("HTTP 400, unrecognized code");
  });
});

describe("a contradictory success envelope at the CLI (B10)", () => {
  const configAnswer = (call: Call): Response =>
    call.body.operation === "get_configuration"
      ? Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } })
      : Response.json({ error: "unexpected" });

  const cases = [
    ["disable", remoteArgs("disable"), false],
    ["enable", remoteArgs("enable"), false],
    ["promote", ["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], true],
    ["recheck", ["recheck", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], true],
  ] as const;

  for (const [verb, args, local] of cases) {
    test(`${verb}: an own error property refuses with exit 1 and no banner`, async () => {
      const body = {
        op: verb === "promote" ? "promote" : verb === "recheck" ? "recheck" : "status",
        error: null,
        fence_cleared: false,
        update_hashes: ["alice"],
        skipped_hashes: [],
        // Each verb's stored row is otherwise valid for it, so only the own
        // error property can refuse the answer.
        stored: { id: "alice", status: verb === "enable" ? "active" : "deactivated", defaultTrustTier: "endorsed", updatedAt: "2026-12-20T12:00:00.000Z" },
      };
      const result = await invoke([...args], (call) => (local && call.body.operation === "get_configuration" ? configAnswer(call) : Response.json(body)));
      expect(result.exited, result.errors).toBe(true);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain("✅");
      expect(result.errors).toContain("malformed success response");
    });
  }
});

/**
 * B8: one independent expected table. The pairs below are written out here
 * rather than imported, so the implementation and this expectation cannot
 * drift together. In the typed status/code rows, a pair proves no write
 * for the listed verbs. Other verbs have an unconfirmed outcome.
 */
describe("the closed outcome table, all four verbs (B8)", () => {
  type VerbName = "enable" | "disable" | "promote" | "recheck";
  const VERBS: VerbName[] = ["enable", "disable", "promote", "recheck"];
  const PAIRS: Array<
    | { status: number; code: string; verbs: VerbName[]; target?: "--ops-port" | "--ops-port with --instance" }
    | { status: number; code: "untyped"; forVerbs: VerbName[] }
    | { code: "guard"; forVerbs: VerbName[] }
  > = [
    { status: 400, code: "invalid_agent_command", verbs: ["enable", "disable", "promote", "recheck"] },
    { status: 400, code: "invalid_agent_id", verbs: ["enable", "disable", "promote", "recheck"] },
    { status: 401, code: "authentication required", verbs: ["enable", "disable", "promote", "recheck"] },
    { status: 403, code: "forbidden", verbs: ["enable", "disable", "promote", "recheck"] },
    { status: 404, code: "agent_not_found", verbs: ["enable", "disable", "promote", "recheck"] },
    { status: 403, code: "surface_principal_dormant", verbs: ["promote"] },
    { status: 403, code: "principal_policy_invalid", verbs: ["promote"] },
    { status: 409, code: "stored_row_changed", verbs: ["enable", "disable", "promote"] },
    // Excluded: each has an emit site after a staged or committed write.
    { status: 503, code: "agent_busy", verbs: [] },
    { status: 503, code: "agent_lookup_failed", verbs: [] },
    { status: 503, code: "agent_write_unavailable", verbs: [] },
    // Also unconfirmed.
    { status: 503, code: "write_outcome_unknown", verbs: [] },
    { status: 503, code: "agent_lock_unavailable", verbs: [] },
    // An unknown code, and a recognized code at a status it never uses.
    { status: 418, code: "teapot_error", verbs: [] },
    { status: 409, code: "forbidden", verbs: [] },
    { status: 403, code: "forbidden", verbs: ["enable", "disable", "recheck"], target: "--ops-port" },
    { status: 403, code: "forbidden", verbs: ["enable", "disable", "recheck"], target: "--ops-port with --instance" },
    { status: 404, code: "untyped", forVerbs: ["recheck"] },
    { status: 405, code: "untyped", forVerbs: ["promote", "recheck"] },
    { code: "guard", forVerbs: ["promote", "recheck"] },
  ];
  const ORIGIN = REMOTE_INSTANCE.replace(/\/$/, "");
  const secondLine = "A deactivated principal cannot re-enable itself; run enable as a different eligible administrator.";
  const olderFlairLine = "If this instance runs an older Flair than this CLI, upgrade it first, then retry.";

  for (const verb of VERBS) {
    for (const pair of PAIRS) {
      const target = "target" in pair ? pair.target : undefined;
      if ("forVerbs" in pair && !pair.forVerbs.includes(verb)) continue;
      if (target && verb === "promote") continue;
      const known = "verbs" in pair && pair.verbs.includes(verb);
      const guard = !("status" in pair);
      const local = verb === "promote" || target === "--ops-port" || "forVerbs" in pair;
      const args = [verb, "alice"];
      if (verb === "promote") args.push("endorsed");
      if (local || target) args.push("--ops-port", String(LOCAL_OPS_PORT));
      if (!local) args.push("--instance", REMOTE_INSTANCE);
      args.push("--admin-pass", local ? "local-pass" : "target-pass-2114");
      const origin = local ? `http://127.0.0.1:${LOCAL_HTTP_PORT}` : ORIGIN;
      const label = target ? `${target} under FLAIR_URL` : guard ? "guard after configuration" : `${pair.status} ${pair.code}`;
      test(`${verb} + ${label}${"verbs" in pair ? known ? ": no change was made" : ": outcome not confirmed" : ""}`, async () => {
        if (guard) simulateProvableInstances("127.0.0.1", { HTTP_PROXY: "http://proxy.example:3128" });
        const result = await invoke(args, (call) => {
          if (local && call.body.operation === "get_configuration") {
            return Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } });
          }
          if (guard) throw new Error("unexpected command");
          return pair.code === "untyped" ? new Response("", { status: pair.status })
            : Response.json({ error: pair.code }, { status: pair.status });
        }, target ? { FLAIR_URL: SINK } : {});
        expect(result.code).toBe(1);
        expect(result.logs).toBe("");
        expect(result.errors).not.toContain("warning:");
        const urls = local ? [`http://127.0.0.1:${LOCAL_OPS_PORT}/`] : [];
        if (!guard) urls.push(`${origin}/AgentAdminMutation`);
        expect(result.calls.map((call) => call.url)).toEqual(urls);
        if (local) expect(result.calls[0].body).toEqual({ operation: "get_configuration" });
        if (guard) {
          expect(result.errors).toBe(
            `Error: ${verb} for alice on ${origin} was refused before sending: the destination guard refused the command request before transmitting it.`,
          );
          return;
        }
        expect(result.calls.at(-1)?.body).toEqual(
          verb === "promote" ? { op: "promote", id: "alice", defaultTrustTier: "endorsed" }
            : verb === "recheck" ? { op: "recheck", id: "alice" }
            : { op: "status", id: "alice", status: verb === "enable" ? "active" : "deactivated" },
        );
        if (pair.code === "untyped" && verb === "promote") {
          expect(result.errors).toBe(
            `Error: ${origin} answered the AgentAdminMutation command with an untyped HTTP ${pair.status}, and this CLI ` +
              "promotes a principal only through that command. Upgrade the instance if it does not serve the command, then retry.",
          );
          return;
        }
        const observed = pair.code === "teapot_error" || pair.code === "untyped"
          ? `HTTP ${pair.status}, unrecognized code` : `HTTP ${pair.status} ${pair.code}`;
        const hint = `${local ? `--ops-port ${LOCAL_OPS_PORT}` : `--instance ${ORIGIN}`} --admin-user admin --admin-pass-file '<path>'`;
        if (known) {
          const subject = pair.status === 404 && pair.code === "agent_not_found" ? `no principal alice on ${origin}` : pair.code;
          const lines = [`Error: ${verb} refused for alice on ${origin}: ${subject}; no change was made`];
          if (pair.status === 400 && pair.code === "invalid_agent_command") lines.push(olderFlairLine);
          if (verb === "enable" && pair.status === 401) lines.push(secondLine);
          expect(result.errors).toBe(lines.join("\n"));
        } else if (verb === "recheck") {
          expect(result.errors).toBe(
            `Error: outcome not confirmed for alice on ${origin} (${observed}); retry the recheck, or inspect the principal on ${origin} directly.`,
          );
        } else {
          expect(result.errors).toBe(
            `Error: outcome not confirmed for alice on ${origin} (${observed}); check it with: flair principal recheck ${hint} -- alice`,
          );
        }
      });
    }
  }

  test("a 503 carrying agent_busy reports the code, not the 503 alone", async () => {
    const result = await invoke(remoteArgs("disable"), () => Response.json({ error: "agent_busy" }, { status: 503 }));
    expect(result.errors).toContain("HTTP 503 agent_busy");
    expect(result.errors).not.toContain("no change was made");
  });

  test("a recognized code carrying an unknown remedy is still reported by code", async () => {
    const result = await invoke(["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], (call) =>
      call.body.operation === "get_configuration"
        ? Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } })
        : Response.json({ error: "forbidden", remedy: "REMEDY-MARKER" }, { status: 403 }));
    expect(result.errors).toContain("promote refused for alice");
    expect(result.errors).toContain("forbidden");
    expect(result.logs).toBe("");
    expect(result.errors).not.toContain("REMEDY-MARKER");
  });
});

/**
 * The real `proveLocalInstancePair` runs with simulated OS reads and configuration.
 */
describe("local pair proof refusals (B4)", () => {
  const refusalText = (verb: string) =>
    `Error: could not prove that the operations endpoint on ${LOCAL_OPS_PORT} belongs to one local Flair instance; ` +
    `refusing to ${verb} the principal before any write. Run flair doctor to check this instance.`;
  const verbs: Array<{ verb: string; args: string[]; phrase: string }> = [
    { verb: "disable", args: ["disable", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], phrase: "disable" },
    { verb: "enable", args: ["enable", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], phrase: "enable" },
    { verb: "promote", args: ["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], phrase: "promote" },
    { verb: "recheck", args: ["recheck", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"], phrase: "recheck" },
  ];

  for (const { verb, args, phrase } of verbs) {
    test(`${verb}: a configuration bind host is never printed and no mutation is sent`, async () => {
      const result = await invoke(args, () => Response.json({
        http: { port: `CONFIG-MARKER:${LOCAL_HTTP_PORT}` },
        operationsApi: { network: { port: LOCAL_OPS_PORT } },
      }));
      expect(result.code).toBe(1);
      expect(result.errors).toBe(refusalText(phrase));
      expect(result.logs).toBe("");
      expect(result.errors).not.toContain("CONFIG-MARKER");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].url).toBe(`http://127.0.0.1:${LOCAL_OPS_PORT}/`);
      expect(result.calls[0].body.operation).toBe("get_configuration");
    });

    test(`${verb}: a malformed configuration port refuses instead of throwing`, async () => {
      const result = await invoke(args, () => ({
        ok: true,
        status: 200,
        json: async () => ({ http: { port: Object.create(null) }, operationsApi: { network: { port: LOCAL_OPS_PORT } } }),
      } as unknown as Response));
      expect(result.code).toBe(1);
      expect(result.logs).toBe("");
      expect(result.errors).toBe(refusalText(phrase));
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].body.operation).toBe("get_configuration");
    });

    for (const [label, config] of [
      ["an HTTP port array", { http: { port: [`127.0.0.1:${LOCAL_HTTP_PORT}`] }, operationsApi: { network: { port: LOCAL_OPS_PORT } } }],
      ["an HTTP port object whose toString is null", { http: { port: { toString: null } }, operationsApi: { network: { port: LOCAL_OPS_PORT } } }],
      ["an operations port array", { http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: [LOCAL_OPS_PORT] } } }],
    ] as const) {
      test(`${verb}: ${label} in the configuration answer is refused before coercion`, async () => {
        const result = await invoke(args, () => Response.json(config));
        expect(result.code).toBe(1);
        expect(result.logs).toBe("");
        expect(result.errors).toBe(refusalText(phrase));
        expect(result.calls.map((call) => [call.url, call.body.operation])).toEqual([
          [`http://127.0.0.1:${LOCAL_OPS_PORT}/`, "get_configuration"],
        ]);
      });
    }
  }

  test("disable reports the selected port on a configuration mismatch", async () => {
    const result = await invoke(verbs[0].args, () => Response.json({
      http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` },
      operationsApi: { network: { port: LOCAL_OPS_PORT + 1 } },
    }));
    expect(result.code).toBe(1);
    expect(result.errors).toBe(refusalText("disable"));
    expect(result.calls).toHaveLength(1);
  });
});

/** Split a printed command into words, honouring single quotes. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quoted = false;
  for (const ch of command) {
    if (ch === "'") { quoted = !quoted; continue; }
    if (!quoted && /\s/.test(ch)) { if (word) words.push(word); word = ""; continue; }
    word += ch;
  }
  if (word) words.push(word);
  return words;
}

/**
 * B3: for the disable, promote and option-like-id cases below, the printed
 * recovery command names the selected instance and administrator and replays through the
 * real Commander registration; the remote recheck cases render the stored
 * trust tier. Ambient target variables are decoys in the replays.
 */
describe("the recovery command replays against the selected instance (B3)", () => {
  // For a remote command `--instance` wins over an ambient FLAIR_URL; for a
  // local command the explicit --ops-port does. The printed command names the
  // password file; FLAIR_ADMIN_PASS is a decoy too.
  const REMOTE_DECOYS = { FLAIR_URL: "https://sink.example:9", FLAIR_OPS_PORT: "1", FLAIR_TARGET: "https://sink.example:9", FLAIR_ADMIN_PASS: "decoy-pass", FLAIR_OPS_TARGET: "https://sink.example:9" };
  const LOCAL_DECOYS = { FLAIR_URL: "https://sink.example:9", FLAIR_OPS_PORT: "1", FLAIR_TARGET: "https://sink.example:9", FLAIR_ADMIN_PASS: "decoy-pass", FLAIR_OPS_TARGET: "https://sink.example:9" };
  const config = (call: Call) => call.body.operation === "get_configuration"
    ? Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } })
    : null;
  const printed = (stderr: string): string => {
    const marker = "check it with: ";
    const at = stderr.indexOf(marker);
    expect(at, stderr).toBeGreaterThan(-1);
    return stderr.slice(at + marker.length);
  };

  // What an operator puts in place of `<path>`.
  const dir = mkdtempSync(join(tmpdir(), "flair-recheck-pass-"));
  const passFile = join(dir, "admin-pass");
  writeFileSync(passFile, "local-pass\n", { mode: 0o600 });
  const remotePassFile = join(dir, "remote-admin-pass");
  writeFileSync(remotePassFile, "target-pass-2114\n", { mode: 0o600 });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const basic = (user: string, pass = "local-pass") => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

  for (const [verb, action, args] of [
    ["enable", "enable", ["alice"]],
    ["disable", "disable", ["alice"]],
    ["promote", "promotion", ["alice", "endorsed"]],
    ["recheck", "recheck", ["alice"]],
  ] as const) {
    test(`a local ${verb} without a password names the three ways to give one`, async () => {
      const result = await invoke([verb, ...args, "--ops-port", String(LOCAL_OPS_PORT)], () => Response.json({}));
      expect(result.code).toBe(1);
      expect(result.calls).toHaveLength(0);
      expect(result.errors).toBe(`Error: --admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS required for a local ${action} of a principal.`);
    });
  }

  test("recheck takes a remote instance and renders the recognized stored tier", async () => {
    const result = await invoke(["recheck", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"],
      () => Response.json({ op: "recheck", fence_cleared: true, stored: { id: "alice", status: "active", defaultTrustTier: "endorsed" } }));
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].url).toBe(REMOTE_POST);
    expect(result.calls[0].body).toEqual({ op: "recheck", id: "alice" });
    expect(result.logs).toContain("stored status: active");
    expect(result.logs).toContain("stored trust tier: endorsed");
  });

  for (const tier of ["corroborated", "unverified"] as const) {
    test(`recheck renders the stored ${tier} tier`, async () => {
      const result = await invoke(["recheck", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"],
        () => Response.json({ op: "recheck", fence_cleared: false, stored: { id: "alice", status: "deactivated", defaultTrustTier: tier } }));
      expect(result.code).toBe(0);
      expect(result.logs).toContain(`stored trust tier: ${tier}`);
    });
  }

  test("an unrecognized stored tier is not echoed", async () => {
    const result = await invoke(["recheck", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"],
      () => Response.json({ op: "recheck", fence_cleared: false, stored: { id: "alice", status: "active", defaultTrustTier: "TIER-MARKER" } }));
    expect(result.code).toBe(0);
    expect(result.logs).toContain("stored trust tier: unspecified");
    expect(result.logs).not.toContain("TIER-MARKER");
    expect(result.errors).not.toContain("TIER-MARKER");
  });

  test("a remote recheck still demands an explicit credential, never the local one", async () => {
    const result = await invoke(["recheck", "alice", "--instance", REMOTE_INSTANCE], () => Response.json({}), { FLAIR_ADMIN_PASS: "local-pass" });
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(0);
    expect(result.errors).toContain("--admin-pass <pass> or --admin-pass-file <path> is required for a remote --instance");
  });

  test("a local disable's printed command replays to the local instance and reports its stored state", async () => {
    const first = await invoke(["disable", "alice", "--ops-port", String(LOCAL_OPS_PORT), "--admin-user", "ops admin", "--admin-pass", "local-pass"],
      (call) => config(call) ?? Response.json({ error: "write_outcome_unknown" }, { status: 503 }));
    const command = printed(first.errors);
    expect(command).toBe(`flair principal recheck --ops-port ${LOCAL_OPS_PORT} --admin-user 'ops admin' --admin-pass-file '<path>' -- alice`);
    const words = shellWords(command).map((word) => (word === "<path>" ? passFile : word));
    expect(words.slice(0, 2)).toEqual(["flair", "principal"]);
    const replay = await invoke(words.slice(2), (call) =>
      config(call) ?? Response.json({ op: "recheck", fence_cleared: false, stored: { id: "alice", status: "deactivated" } }), LOCAL_DECOYS);
    expect(replay.code).toBe(0);
    const commands = replay.calls.filter((call) => call.url.endsWith("/AgentAdminMutation"));
    expect(commands).toHaveLength(1);
    expect(commands[0].url).toBe(`http://127.0.0.1:${LOCAL_HTTP_PORT}/AgentAdminMutation`);
    expect(commands[0].body).toEqual({ op: "recheck", id: "alice" });
    expect(new Headers(commands[0].init.headers).get("authorization")).toBe(basic("ops admin"));
    expect(replay.calls.some((call) => call.url.includes("sink.example") || call.url.includes(":1/"))).toBe(false);
    expect(replay.logs).toContain("stored status: deactivated");
  });

  test("a local promote's printed command replays to the local instance under an ambient FLAIR_URL", async () => {
    const first = await invoke(["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"],
      (call) => config(call) ?? Response.json({ error: "write_outcome_unknown" }, { status: 503 }), { ...LOCAL_DECOYS, FLAIR_ADMIN_USER: "ops" });
    const command = printed(first.errors);
    expect(command).toBe(`flair principal recheck --ops-port ${LOCAL_OPS_PORT} --admin-user ops --admin-pass-file '<path>' -- alice`);
    const words = shellWords(command).map((word) => (word === "<path>" ? passFile : word));
    expect(words.slice(0, 2)).toEqual(["flair", "principal"]);
    const replay = await invoke(words.slice(2), (call) =>
      config(call) ?? Response.json({ op: "recheck", fence_cleared: true, stored: { id: "alice", status: "active", defaultTrustTier: "endorsed" } }), LOCAL_DECOYS);
    expect(replay.code, replay.errors).toBe(0);
    expect(replay.calls.map((call) => call.url)).toEqual([
      `http://127.0.0.1:${LOCAL_OPS_PORT}/`,
      `http://127.0.0.1:${LOCAL_HTTP_PORT}/AgentAdminMutation`,
    ]);
    expect(replay.calls[1].body).toEqual({ op: "recheck", id: "alice" });
    expect(new Headers(replay.calls[1].init.headers).get("authorization")).toBe(basic("ops"));
    expect(replay.logs).toContain("stored trust tier: endorsed");
  });

  test("a remote disable of an option-like id prints a command that replays with that id and destination", async () => {
    const first = await invoke(["disable", "--instance", REMOTE_INSTANCE, "--admin-user", "hub-admin", "--admin-pass", "target-pass-2114", "--", "-alice"],
      () => Response.json({ error: "write_outcome_unknown" }, { status: 503 }));
    const command = printed(first.errors);
    expect(command).toBe(
      `flair principal recheck --instance ${REMOTE_INSTANCE} --admin-user hub-admin --admin-pass-file '<path>' -- -alice`,
    );
    const words = shellWords(command).map((word) => (word === "<path>" ? remotePassFile : word));
    expect(words.slice(0, 2)).toEqual(["flair", "principal"]);
    const replay = await invoke(words.slice(2), () =>
      Response.json({ op: "recheck", fence_cleared: true, stored: { id: "-alice", status: "active", defaultTrustTier: "unverified" } }), REMOTE_DECOYS);
    expect(replay.code, replay.errors).toBe(0);
    expect(replay.calls).toHaveLength(1);
    expect(replay.calls[0].url).toBe(REMOTE_POST);
    expect(replay.calls[0].body).toEqual({ op: "recheck", id: "-alice" });
    expect(new Headers(replay.calls[0].init.headers).get("authorization")).toBe(basic("hub-admin", "target-pass-2114"));
    expect(replay.logs).toContain("stored trust tier: unverified");
  });

  test("a printed disable signs in as the administrator it names, with the password in the file", async () => {
    const command = principalCommandFor("disable", "alice", recoveryHint({
      httpUrl: `http://127.0.0.1:${LOCAL_HTTP_PORT}`, opsUrl: `http://127.0.0.1:${LOCAL_OPS_PORT}/`, adminUser: "ops admin",
    }));
    expect(command).toBe(`flair principal disable --ops-port ${LOCAL_OPS_PORT} --admin-user 'ops admin' --admin-pass-file '<path>' -- alice`);
    const words = shellWords(command).map((word) => (word === "<path>" ? passFile : word));
    expect(words.slice(0, 2)).toEqual(["flair", "principal"]);
    const replay = await invoke(words.slice(2), (call) => config(call) ?? okBody("alice", "deactivated"),
      { ...LOCAL_DECOYS, FLAIR_ADMIN_USER: "decoy-user" });
    expect(replay.code, replay.errors).toBe(0);
    expect(replay.calls.map((call) => call.url)).toEqual([
      `http://127.0.0.1:${LOCAL_OPS_PORT}/`,
      `http://127.0.0.1:${LOCAL_HTTP_PORT}/AgentAdminMutation`,
    ]);
    expect(replay.calls[1].body).toEqual({ op: "status", id: "alice", status: "deactivated" });
    for (const call of replay.calls) expect(new Headers(call.init.headers).get("authorization")).toBe(basic("ops admin"));
  });
});

/**
 * B9: the served origin's redirect against real local listeners. The
 * operations listener answers the pair proof, the served listener answers one
 * 307, and a third real listener is the redirect destination: it must receive
 * nothing.
 */
describe("a served-origin redirect never reaches its destination (B9)", () => {
  test("a 307 from the served origin is unconfirmed and the redirect target sees no request", async () => {
    const destinations: string[] = [];
    const served: string[] = [];
    const target = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) { destinations.push(req.url); return Response.json({ ok: true }); },
    });
    const http = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) { served.push(req.url); return new Response(null, { status: 307, headers: { Location: `http://127.0.0.1:${target.port}/AgentAdminMutation` } }); },
    });
    let opsPort = 0;
    const ops = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch() {
        return Response.json({ http: { port: `127.0.0.1:${http.port}` }, operationsApi: { network: { port: opsPort } } });
      },
    });
    opsPort = Number(ops.port);
    try {
      const result = await invoke(
        ["disable", "alice", "--ops-port", String(opsPort), "--admin-pass", "loop-pass"],
        () => { throw new Error("the real fetch must answer this case"); },
        {},
        { realFetch: true },
      );
      expect(result.code).toBe(1);
      expect(result.errors).toContain("HTTP 307, unrecognized code");
      expect(result.errors).toContain("outcome not confirmed");
      expect(served, "the served origin answered the one command").toHaveLength(1);
      expect(destinations, "the redirect was never followed").toHaveLength(0);
      expect(result.logs).not.toContain("Principal");
    } finally {
      target.stop(true);
      http.stop(true);
      ops.stop(true);
    }
  });

  test("a lookup that answers a non-2xx with a valid row is unverified, not a write", async () => {
    const result = await invoke(remoteArgs("disable"), (call) => {
      if (call.url === REMOTE_POST) return new Response("", { status: 404 });
      return new Response(JSON.stringify([{ id: "alice", status: "active" }]), { status: 500 });
    });
    expect(result.code).toBe(1);
    expect(result.errors.split("\n").filter((line) => line.startsWith("warning:"))).toHaveLength(1);
    expect(result.calls.slice(1).map((call) => call.body.operation)).toEqual(["search_by_value"]);
  });
});

/** flair#3681: a 400 invalid_agent_command from an older instance names the upgrade remedy. */
describe("an older instance's invalid_agent_command (flair#3681)", () => {
  const upgradeLine = "If this instance runs an older Flair than this CLI, upgrade it first, then retry.";
  const answer = (call: Call) => call.body.operation === "get_configuration"
    ? Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } })
    : Response.json({ error: "invalid_agent_command" }, { status: 400 });
  const argsFor = (verb: "enable" | "promote") => verb === "enable"
    ? ["enable", "alice", "--instance", REMOTE_INSTANCE, "--admin-pass", "target-pass-2114"]
    : ["promote", "alice", "endorsed", "--ops-port", String(LOCAL_OPS_PORT), "--admin-pass", "local-pass"];

  for (const verb of ["enable", "promote"] as const) {
    test(`${verb} prints the upgrade line on 400 invalid_agent_command`, async () => {
      const result = await invoke(argsFor(verb), answer);
      expect(result.code).toBe(1);
      expect(result.errors).toContain(upgradeLine);
    });

    test(`${verb} does not print it on 404 agent_not_found`, async () => {
      const result = await invoke(argsFor(verb), (call) => call.body.operation === "get_configuration"
        ? Response.json({ http: { port: `127.0.0.1:${LOCAL_HTTP_PORT}` }, operationsApi: { network: { port: LOCAL_OPS_PORT } } })
        : Response.json({ error: "agent_not_found" }, { status: 404 }));
      expect(result.code).toBe(1);
      expect(result.errors).toContain("no change was made");
      expect(result.errors).not.toContain(upgradeLine);
    });
  }
});
