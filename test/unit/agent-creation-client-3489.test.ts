/**
 * agent-creation-client-3489.test.ts — flair#3489 slice 2b-i: the typed client's
 * closed prepare request, its answer shapes, the refusals that prove no write,
 * the upgrade answer, and the journal basis R3 requires.
 */
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { observedAnswer, prepareAgentCreation, prepareAgentRotation, rotateAgentKey } from "../../src/lib/agent-creation.js";
import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { program } from "../../src/cli.js";
import {
  isKnownNoWrite,
  isServerUpgradeAnswer,
  prepareRequestProblem,
  verifyAgentAdminMutationBody,
  verifyAgentPrepareBody,
} from "../../src/lib/agent-admin-mutation.js";
import { soleAgentEntryForBasis } from "../../resources/write-journal-confirmation.js";

const KEY = "A".repeat(43);

describe("the closed prepare request this CLI sends (R2)", () => {
  test("the sender stops an invalid id or purpose before fetch", async () => {
    const restore = simulateProvableInstances();
    const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected send"));
    try {
      const target = { httpUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925", adminUser: "admin", adminPass: "test" };
      for (const [id, purpose] of [["bad.id", "agentAdd"], ["agent-a", "remove"]] as const) {
        expect(await prepareAgentCreation(target, id, purpose as "agentAdd")).toEqual({ kind: "not_sent" });
      }
      expect(send).not.toHaveBeenCalled();
      await prepareAgentCreation(target, "agent-a", "agentAdd");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      restore();
    }
  });

  test("unrecognized errors are not echoed", () => {
    expect(observedAnswer({ kind: "typed_error", status: 503, code: "untrusted" })).toBe("HTTP 503, unrecognized code");
  });

  test("the four implemented purposes are the closed shape", () => {
    for (const purpose of ["bootstrap", "agentAdd", "addPrincipal", "rotateKey"]) {
      expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: purpose })).toBeNull();
    }
  });

  test("an extra key, a missing field, an unimplemented purpose and a non-string id are refused locally", () => {
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "agentAdd", mode: "bootstrap" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "remove" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: 7, for: "agentAdd" })).not.toBeNull();
  });
});

describe("a prepare answer is validated against the purpose it answered", () => {
  const command = { op: "prepare", id: "agent-a", for: "agentAdd" } as const;

  test("the exact answer names protocol 1, the request's purpose and a mode", () => {
    const verdict = verifyAgentPrepareBody(
      { op: "prepare", for: "agentAdd", id: "agent-a", protocol: 1, mode: "bootstrap", version: null },
      command,
    );
    expect(verdict).toEqual({ verdict: "prepared", mode: "bootstrap", version: null });
  });

  test("a different purpose, a version, or a mode that is not a mode is not this request's answer", () => {
    const base = { op: "prepare", for: "agentAdd", id: "agent-a", protocol: 1, mode: "bootstrap", version: null };
    expect(verifyAgentPrepareBody({ ...base, op: "insertAgent" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...base, id: "other" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...base, for: "addPrincipal" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...base, version: "3" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...base, mode: null }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...base, protocol: 2 }, command).verdict).toBe("invalid");
  });

  test("bootstrap is the only mode a bootstrap purpose may answer", () => {
    const verdict = verifyAgentPrepareBody(
      { op: "prepare", for: "bootstrap", id: "agent-a", protocol: 1, mode: "ordinary", version: null },
      { op: "prepare", id: "agent-a", for: "bootstrap" },
    );
    expect(verdict.verdict).toBe("invalid");
  });

  test("addPrincipal answers no mode", () => {
    const addCommand = { op: "prepare", id: "agent-a", for: "addPrincipal" } as const;
    const ok = verifyAgentPrepareBody(
      { op: "prepare", for: "addPrincipal", id: "agent-a", protocol: 1, mode: null, version: null },
      addCommand,
    );
    expect(ok).toEqual({ verdict: "prepared", mode: null, version: null });
    const bad = verifyAgentPrepareBody(
      { op: "prepare", for: "addPrincipal", id: "agent-a", protocol: 1, mode: "ordinary", version: null },
      addCommand,
    );
    expect(bad.verdict).toBe("invalid");
  });
});

describe("a rotation's prepare answer and command body", () => {
  const command = { op: "prepare", id: "agent-a", for: "rotateKey" } as const;
  const answer = { op: "prepare", for: "rotateKey", id: "agent-a", protocol: 1, mode: null, version: "41" };

  test("rotateKey names no mode and carries the stored version as a string", () => {
    expect(verifyAgentPrepareBody(answer, command)).toEqual({ verdict: "prepared", mode: null, version: "41" });
    for (const version of [null, "", 41]) {
      expect(verifyAgentPrepareBody({ ...answer, version }, command).verdict).toBe("invalid");
    }
    expect(verifyAgentPrepareBody({ ...answer, mode: "bootstrap" }, command).verdict).toBe("invalid");
  });

  test("a rotateKey success confirms exactly this id, the requested key and a timestamp", () => {
    const rotate = { op: "rotateKey", id: "agent-a", expectedVersion: "41", publicKey: KEY } as const;
    const body = {
      op: "rotateKey",
      effect: "updated",
      update_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: { id: "agent-a", publicKey: KEY, updatedAt: "2026-01-02T03:04:05.000Z" },
    };
    expect(verifyAgentAdminMutationBody(body, rotate).ok).toBe(true);
    expect(verifyAgentAdminMutationBody({ ...body, effect: "inserted" }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, update_hashes: ["other"] }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: ["agent-a"] }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, inserted_hashes: ["agent-a"] }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, stored: { ...body.stored, publicKey: "Q".repeat(43) } }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, stored: { id: "agent-a", publicKey: KEY } }, rotate).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, error: null }, rotate).ok).toBe(false);
  });

  test("rotateKey's refusal pairs are the server-proven no-write ones", () => {
    for (const [status, code] of [
      [401, "authentication required"], [403, "forbidden"], [404, "agent_not_found"],
      [403, "surface_principal_dormant"], [403, "principal_policy_invalid"], [409, "stored_row_changed"],
    ] as const) {
      expect(isKnownNoWrite("rotateKey", status, code), code).toBe(true);
    }
    for (const [status, code] of [[400, "invalid_agent_command"], [409, "agent_already_exists"]] as const) {
      expect(isKnownNoWrite("rotateKey", status, code)).toBe(false);
    }
    for (const code of ["agent_busy", "agent_lookup_failed", "agent_write_unavailable", "write_outcome_unknown"]) {
      expect(isKnownNoWrite("rotateKey", 503, code), code).toBe(false);
    }
  });
});

describe("the creation success shapes", () => {
  const now = new Date("2026-01-02T03:04:05.000Z").toISOString();

  test("insertAgent confirms exactly this id and the whole seed row", () => {
    const command = { op: "insertAgent", id: "agent-a", mode: "bootstrap", publicKey: KEY } as const;
    const body = {
      op: "insertAgent",
      effect: "inserted",
      inserted_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: {
        id: "agent-a", name: "agent-a", displayName: "agent-a", type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: KEY,
        createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    };
    const verdict = verifyAgentAdminMutationBody(body, command);
    expect(verdict.ok).toBe(true);
    expect(verifyAgentAdminMutationBody({ ...body, update_hashes: [] }, command).ok).toBe(false);
    for (const field of Object.keys(body.stored)) {
      const stored: Record<string, unknown> = { ...body.stored };
      delete stored[field];
      expect(verifyAgentAdminMutationBody({ ...body, stored }, command).ok, field).toBe(false);
    }
    for (const bad of [{ originatorInstanceId: "" }, { originatorInstanceId: 1 }, { role: "admin" }, { updatedAt: "2026-01-01" }]) {
      expect(verifyAgentAdminMutationBody({ ...body, stored: { ...body.stored, ...bad } }, command).ok).toBe(false);
    }
    expect(verifyAgentAdminMutationBody({ ...body, inserted_hashes: ["agent-b"] }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: ["agent-a"] }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: ["other"] }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, effect: "updated" }, command).ok).toBe(false);
  });

  test("an insert whose stored key is not the requested key is not confirmed", () => {
    const command = { op: "insertAgent", id: "agent-a", mode: "ordinary", publicKey: KEY } as const;
    const body = {
      op: "insertAgent",
      effect: "inserted",
      inserted_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: {
        id: "agent-a", name: "agent-a", displayName: "agent-a", type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: Buffer.alloc(32, 1).toString("base64url"),
        createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    };
    expect(verifyAgentAdminMutationBody(body, command).ok).toBe(false);
  });

  test("addPrincipal reports an insert and a write-back as different effects", () => {
    const command = {
      op: "addPrincipal", id: "agent-a", kind: "agent", name: "Agent A", admin: true,
      defaultTrustTier: "endorsed", runtime: null, publicKey: KEY,
    } as const;
    const created = {
      op: "addPrincipal",
      effect: "inserted",
      inserted_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: {
        id: "agent-a", name: "Agent A", displayName: "Agent A", kind: "agent", type: "agent",
        status: "active", publicKey: KEY, defaultTrustTier: "endorsed", role: "admin", admin: true,
        runtime: null, createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    };
    expect(verifyAgentAdminMutationBody(created, command).ok).toBe(true);
    const writtenBack = {
      op: "addPrincipal",
      effect: "updated",
      update_hashes: ["agent-a"],
      skipped_hashes: [],
      stored: {
        id: "agent-a", name: "Agent A", displayName: "Agent A", kind: "agent", type: "agent",
        status: "active", defaultTrustTier: "endorsed", role: "admin", admin: true, runtime: null,
        updatedAt: now,
      },
    };
    expect(verifyAgentAdminMutationBody(writtenBack, command).ok).toBe(true);
    for (const body of [writtenBack, created]) {
      const ack = body === writtenBack ? "update_hashes" : "inserted_hashes";
      const missing: Record<string, unknown> = { ...body };
      delete missing[ack];
      expect(verifyAgentAdminMutationBody(missing, command).ok).toBe(false);
      for (const hashes of [["other"], [command.id, command.id], [[command.id]], command.id]) {
        expect(verifyAgentAdminMutationBody({ ...body, [ack]: hashes }, command).ok).toBe(false);
      }
      expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: [command.id] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: ["other"] }, command).ok).toBe(false);
      for (const field of Object.keys(body.stored)) {
        const stored: Record<string, unknown> = { ...body.stored };
        delete stored[field];
        expect(verifyAgentAdminMutationBody({ ...body, stored }, command).ok, field).toBe(false);
        stored[field] = {};
        expect(verifyAgentAdminMutationBody({ ...body, stored }, command).ok, field).toBe(false);
      }
    }
    expect(verifyAgentAdminMutationBody(writtenBack, { ...command, runtime: "cli" }).ok).toBe(false);
    for (const field of ["publicKey", "createdAt", "originatorInstanceId", "_syncedFrom", "_originatorInstanceId", "_syncedAt"]) {
      const stored = { ...writtenBack.stored, [field]: null };
      expect(verifyAgentAdminMutationBody({ ...writtenBack, stored }, command).ok, field).toBe(false);
    }
    expect(verifyAgentAdminMutationBody({ ...writtenBack, inserted_hashes: [] }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...created, update_hashes: [] }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...writtenBack, effect: "inserted" }, command).ok).toBe(false);
  });
});

describe("the refusals that prove no write, and the upgrade answer (R2, R5)", () => {
  test("the no-write classifier scopes creation pairs by verb", () => {
    for (const op of ["prepare", "insertAgent", "addPrincipal"] as const) {
      for (const [status, code, expected] of [
        [400, "invalid_agent_command", false], [400, "invalid_agent_id", false],
        [401, "authentication required", true], [403, "forbidden", true],
        [403, "surface_principal_dormant", op !== "insertAgent"], [403, "principal_policy_invalid", op !== "insertAgent"],
        [409, "stored_row_changed", op !== "prepare"], [409, "bootstrap_roster_not_empty", op !== "addPrincipal"],
        [409, "agent_already_exists", op === "insertAgent"], [409, "originator_instance_immutable", op === "addPrincipal"],
      ] as const) {
        expect(isKnownNoWrite(op, status, code)).toBe(expected);
        expect(isKnownNoWrite(op, status + 1, code)).toBe(false);
        expect(isKnownNoWrite(op, 503, code)).toBe(false);
      }
      for (const code of ["agent_busy", "agent_lock_unavailable", "agent_write_unavailable", "principal_roster_unreadable", "write_outcome_unknown"]) {
        expect(isKnownNoWrite(op, 503, code)).toBe(false);
      }
    }
  });

  test("a typed invalid command and an untyped 404/405 ask for a server upgrade; neither is no-write for prepare", () => {
    expect(isServerUpgradeAnswer({ kind: "typed_error", status: 400, code: "invalid_agent_command" })).toBe(true);
    expect(isServerUpgradeAnswer({ kind: "untyped_status", status: 404 })).toBe(true);
    expect(isServerUpgradeAnswer({ kind: "untyped_status", status: 405 })).toBe(true);
    expect(isServerUpgradeAnswer({ kind: "typed_error", status: 500, code: "invalid_agent_command" })).toBe(false);
    expect(isServerUpgradeAnswer({ kind: "untyped_status", status: 409 })).toBe(false);
    expect(isKnownNoWrite("prepare", 400, "invalid_agent_command")).toBe(false);
  });
});

describe("R3: the journal entry's before must be the pre-stage basis", () => {
  const store = {};
  const entry = (before: unknown, extra: Record<string, unknown> = {}) => ({
    operation: { store, key: "agent-a", skipped: false, superseded: false, ...extra },
    before,
    applied: true,
  });

  test("a create matches an absent before, and only that", () => {
    expect(soleAgentEntryForBasis([entry(undefined)], store, "agent-a", null)).not.toBeNull();
    expect(soleAgentEntryForBasis([entry(null)], store, "agent-a", null)).not.toBeNull();
    expect(soleAgentEntryForBasis([entry({ id: "agent-a" })], store, "agent-a", null)).toBeNull();
  });

  test("a write-back matches only the full stored row it read", () => {
    const basis = { id: "agent-a", kind: "agent", publicKey: KEY, createdAt: "2026-01-01T00:00:00.000Z" };
    expect(soleAgentEntryForBasis([entry({ ...basis })], store, "agent-a", basis)).not.toBeNull();
    expect(soleAgentEntryForBasis([entry({ ...basis, name: "changed" })], store, "agent-a", basis)).toBeNull();
  });

  test("a skipped, superseded or unapplied entry is not evidence", () => {
    expect(soleAgentEntryForBasis([entry(null, { skipped: true })], store, "agent-a", null)).toBeNull();
    expect(soleAgentEntryForBasis([entry(null, { superseded: true })], store, "agent-a", null)).toBeNull();
    expect(soleAgentEntryForBasis([{ ...entry(null), applied: false }], store, "agent-a", null)).toBeNull();
    expect(soleAgentEntryForBasis([entry(null), entry(null)], store, "agent-a", null)).toBeNull();
  });
});

/**
 * The rotate-key command end to end against a stand-in server: the guarded
 * transport, the closed refusal table, and the files a failed rotation keeps.
 */
describe("flair agent rotate-key over the administrator command", () => {
  const ID = "agent-rotate-cli";
  const HTTP_PORT = "11912";
  const OPS_PORT = "11911";
  let home: string;
  let keysDir: string;
  let restoreGuards: () => void;
  let restoreFetch: (() => void) | null = null;
  let savedHome: string | undefined;

  /** A JSON answer with the given status. */
  function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  type Scenario = {
    prepare: () => Response;
    rotate?: (sent: any) => Response;
    readback?: (key: string) => Response;
  };

  /** Route the command's requests: prepare and rotateKey to the command, reads to the ops API. */
  function server(scenario: Scenario): { sent: any[] } {
    const sent: any[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ url, method: init?.method ?? "GET", body });
      if (url.endsWith("/AgentAdminMutation")) {
        if (body?.op === "prepare") return scenario.prepare();
        if (body?.op === "rotateKey") return scenario.rotate ? scenario.rotate(body) : json(200, okRotate(body));
      }
      if (body?.operation === "search_by_value") {
        return json(200, [{ id: ID, publicKey: lastRotateKey }]);
      }
      return json(200, { id: ID, name: ID });
    }) as typeof fetch);
    restoreFetch = () => spy.mockRestore();
    return { sent };
  }

  let lastRotateKey = "";
  function okRotate(sent: any): unknown {
    lastRotateKey = sent.publicKey;
    return {
      op: "rotateKey", effect: "updated", update_hashes: [ID], skipped_hashes: [],
      stored: { id: ID, publicKey: sent.publicKey, updatedAt: "2026-01-02T03:04:05.000Z" },
    };
  }

  /** Run the real command in this process without letting it end the run. */
  async function runRotate(): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.map((a) => String(a)).join(" "));
    });
    const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map((a) => String(a)).join(" "));
    });
    const origExit = process.exit;
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as typeof process.exit;
    let code = 0;
    try {
      await program.parseAsync([
        "agent", "rotate-key", ID,
        "--ops-port", OPS_PORT, "--port", HTTP_PORT,
        "--admin-pass", "throwaway-admin-pass-not-a-secret",
        "--admin-user", "admin",
        "--keys-dir", keysDir,
      ], { from: "user" });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const match = message.match(/^process\.exit\((\d+)\)$/);
      if (!match) throw err;
      code = Number(match[1]);
    } finally {
      process.exit = origExit;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
    // An unset exit code is a success; the command sets 1 with exitCode on the
    // paths that report and return.
    const exitCode: number = typeof process.exitCode === "number" ? process.exitCode : 0;
    return { code: code === 0 ? exitCode : code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  beforeEach(() => {
    process.exitCode = 0;
    home = mkdtempSync(join(tmpdir(), "flair-3489-rotate-cli-"));
    keysDir = join(home, "keys");
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(keysDir, `${ID}.key`), Buffer.alloc(32, 7), { mode: 0o600 });
    savedHome = process.env.HOME;
    process.env.HOME = home;
    restoreGuards = simulateProvableInstances();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    restoreGuards();
    process.exitCode = 0;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("a server without the command answers the upgrade message and generates no key", async () => {
    for (const prepare of [
      () => new Response("not found", { status: 404 }),
      () => new Response("method not allowed", { status: 405 }),
      () => json(400, { error: "invalid_agent_command" }),
    ]) {
      const before = readdirSync(keysDir).sort();
      server({ prepare });
      const result = await runRotate();
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("Upgrade the instance to a server that has it");
      expect(result.stdout).not.toContain("Generating new keypair");
      expect(readdirSync(keysDir).sort()).toEqual(before);
      expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 7))).toBe(true);
    }
  });

  test("a refusal keeps the current, backup and staged files and names them", async () => {
    server({
      prepare: () => json(200, { op: "prepare", for: "rotateKey", id: ID, protocol: 1, mode: null, version: "1" }),
      rotate: (sent) => { lastRotateKey = sent.publicKey; return json(409, { error: "stored_row_changed" }); },
    });
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Key rotation complete");
    expect(result.stderr).toContain("no change was made");
    const files = readdirSync(keysDir);
    expect(files.some((name) => name.includes(".bak."))).toBe(true);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const line of result.stderr.split("\n")) {
      if (line.includes("is kept at")) {
        const path = line.match(/is kept at (\S+)\./)?.[1];
        expect(typeof path === "string" && existsSync(path), "the staged path is real").toBe(true);
      }
    }
    expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 7))).toBe(true);
  });

  test("a lost answer keeps the files, names the recheck and never says complete", async () => {
    server({
      prepare: () => json(200, { op: "prepare", for: "rotateKey", id: ID, protocol: 1, mode: null, version: "1" }),
      // The server may have applied the change even though its answer was lost.
      rotate: (sent) => { lastRotateKey = sent.publicKey; return json(503, { error: "write_outcome_unknown", remedy: "inspect then recheck" }); },
    });
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Key rotation complete");
    expect(result.stdout).not.toContain("Public key updated");
    expect(result.stderr).toContain("could not confirm");
    expect(result.stderr).toContain("recheck");
    expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 7)), "the current key was not replaced").toBe(true);
    expect(readdirSync(keysDir).some((name) => name.includes(".bak."))).toBe(true);
    expect(readdirSync(keysDir).some((name) => name.includes(".tmp-"))).toBe(true);
    expect(exitCodeIsOne(result)).toBe(true);
  });

  test("a malformed success is not confirmed and keeps the files", async () => {
    server({
      prepare: () => json(200, { op: "prepare", for: "rotateKey", id: ID, protocol: 1, mode: null, version: "1" }),
      rotate: () => json(200, { op: "rotateKey" }),
    });
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Public key updated");
    expect(exitCodeIsOne(result)).toBe(true);
  });

  test("a confirmed rotation replaces the key and prints today's output", async () => {
    server({
      prepare: () => json(200, { op: "prepare", for: "rotateKey", id: ID, protocol: 1, mode: null, version: "1" }),
    });
    const result = await runRotate();
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Public key updated in Flair");
    expect(result.stdout).toContain("Key rotation complete");
    expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 7))).toBe(false);
  });

  /** process.exitCode is restored by afterEach; read it before that. */
  function exitCodeIsOne(result: { code: number }): boolean {
    return result.code === 1;
  }
});
