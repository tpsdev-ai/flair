/**
 * agent-creation-client-3489.test.ts — flair#3489 slice 2b-i: the typed client's
 * closed prepare request, its answer shapes, the refusals that prove no write,
 * the upgrade answer, and the journal basis R3 requires.
 */
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { observedAnswer, prepareAgentCreation } from "../../src/lib/agent-creation.js";
import { describe, expect, test, spyOn } from "bun:test";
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
      for (const [id, purpose] of [["bad.id", "agentAdd"], ["agent-a", "rotateKey"]] as const) {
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

  test("the three implemented purposes are the closed shape", () => {
    for (const purpose of ["bootstrap", "agentAdd", "addPrincipal"]) {
      expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: purpose })).toBeNull();
    }
  });

  test("an extra key, a missing field, an unimplemented purpose and a non-string id are refused locally", () => {
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "agentAdd", mode: "bootstrap" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "rotateKey" })).not.toBeNull();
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
    expect(verdict).toEqual({ verdict: "prepared", mode: "bootstrap" });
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
    expect(ok).toEqual({ verdict: "prepared", mode: null });
    const bad = verifyAgentPrepareBody(
      { op: "prepare", for: "addPrincipal", id: "agent-a", protocol: 1, mode: "ordinary", version: null },
      addCommand,
    );
    expect(bad.verdict).toBe("invalid");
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
