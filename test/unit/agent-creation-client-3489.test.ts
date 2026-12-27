/**
 * agent-creation-client-3489.test.ts — flair#3489 slice 2b-i: the typed client's
 * closed prepare request, its answer shapes, the refusals that prove no write,
 * the upgrade answer, and the journal basis R3 requires.
 */
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { provableLoopbackIo } from "../helpers/simulated-instance-guard.ts";
import { PROVISIONED_ADMIN_SOURCE, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.js";
import { LSOF_PATH, PS_PATH } from "../../src/lib/listener-table.js";
import { spawn } from "node:child_process";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { nodeBin } from "../helpers/node-runtime.js";
import {
  insertAgentViaAdminMutation,
  insertIdpPrincipalViaAdminMutation,
  observedAnswer,
  prepareAgentCreation,
  prepareAgentRotation,
  principalCommandFor,
  recoveryHint,
  removeAgentViaAdminMutation,
  rotateAgentKey,
} from "../../src/lib/agent-creation.js";
import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { program } from "../../src/cli.js";
import {
  isKnownNoWrite,
  isServerRefusalCode,
  isServerUpgradeAnswer,
  KNOWN_NO_WRITE,
  prepareRequestProblem,
  verifyAgentAdminMutationBody,
  verifyAgentPrepareBody,
} from "../../src/lib/agent-admin-mutation.js";
import { soleAgentEntryForBasis } from "../../resources/write-journal-confirmation.js";
import nacl from "tweetnacl";
import { creationDestinationProblem, prepareAgentCreationAfterDeployment } from "../../src/lib/agent-creation.js";

const KEY = "A".repeat(43);

describe("the closed prepare request this CLI sends (R2)", () => {
  test("the sender stops an invalid id or purpose before fetch", async () => {
    const restore = simulateProvableInstances();
    const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected send"));
    try {
      const target = { httpUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925", adminUser: "admin", adminPass: "test" };
      for (const [id, purpose] of [["bad.id", "agentAdd"], ["", "remove"]] as const) {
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

  test("the implemented purposes are the closed shape", () => {
    for (const purpose of ["bootstrap", "agentAdd", "addPrincipal", "idpPrincipal", "rotateKey", "remove", "mcpGrant"]) {
      expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: purpose })).toBeNull();
    }
  });

  test("the removal-only id exception starts at the local shape check", () => {
    expect(prepareRequestProblem({ op: "prepare", id: "owner*", for: "remove" })).toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "owner*", for: "rotateKey" })).not.toBeNull();
  });

  test("an extra key, a missing field, an unimplemented purpose and a non-string id are refused locally", () => {
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "agentAdd", mode: "bootstrap" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: "agent-a", for: "unimplemented" })).not.toBeNull();
    expect(prepareRequestProblem({ op: "prepare", id: 7, for: "addPrincipal" })).not.toBeNull();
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

  test("a grant's prepare answer names the machine-client mode and no version", () => {
    const grantCommand = { op: "prepare", id: "mcp-a", for: "mcpGrant" } as const;
    const ok = verifyAgentPrepareBody(
      { op: "prepare", for: "mcpGrant", id: "mcp-a", protocol: 1, mode: "mcpClient", version: null },
      grantCommand,
    );
    expect(ok).toEqual({ verdict: "prepared", mode: null, version: null });
    for (const body of [{ mode: "ordinary" }, { mode: null }, { mode: "bootstrap" }, { version: "1" }]) {
      const answer = { op: "prepare", for: "mcpGrant", id: "mcp-a", protocol: 1, mode: "mcpClient", version: null, ...body };
      expect(verifyAgentPrepareBody(answer, grantCommand).verdict, JSON.stringify(body)).toBe("invalid");
    }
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
    expect(verifyAgentAdminMutationBody({ ...body, stored: { ...body.stored, id: "agent-b" } }, rotate).ok, "another stored id").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, stored: { ...body.stored, updatedAt: "not a time" } }, rotate).ok, "an unparseable timestamp").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, error: null }, rotate).ok).toBe(false);
  });

  test("the refusals this client treats as no-write for rotateKey are exactly these pairs", () => {
    expect(KNOWN_NO_WRITE.filter((pair) => pair.verbs.includes("rotateKey")).map(({ status, code }) => `${status} ${code}`).sort()).toEqual([
      "400 invalid_agent_id",
      "401 authentication required",
      "403 forbidden",
      "403 principal_policy_invalid",
      "403 surface_principal_dormant",
      "404 agent_not_found",
      "409 stored_row_changed",
    ]);
  });
});

describe("a removal's prepare answer and command body", () => {
  const command = { op: "prepare", id: "agent-a", for: "remove" } as const;
  const answer = { op: "prepare", for: "remove", id: "agent-a", protocol: 1, mode: null, version: "41" };

  test("remove names no mode and carries the stored version", () => {
    expect(verifyAgentPrepareBody(answer, command)).toEqual({ verdict: "prepared", mode: null, version: "41" });
    for (const version of [null, "", 41]) {
      expect(verifyAgentPrepareBody({ ...answer, version }, command).verdict).toBe("invalid");
    }
    expect(verifyAgentPrepareBody({ ...answer, mode: "ordinary" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...answer, id: "agent-b" }, command).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...answer, for: "rotateKey" }, command).verdict).toBe("invalid");
  });

  test("a removal success confirms exactly this id as deleted, with no stored row", () => {
    const remove = { op: "remove", id: "agent-a", expectedVersion: "41" } as const;
    const body = { op: "remove", effect: "deleted", deleted_hashes: ["agent-a"], skipped_hashes: [], stored: null };
    expect(verifyAgentAdminMutationBody(body, remove).ok).toBe(true);
    expect(verifyAgentAdminMutationBody({ ...body, effect: "updated" }, remove).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, deleted_hashes: ["other"] }, remove).ok, "another id").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, deleted_hashes: ["agent-a", "agent-b"] }, remove).ok, "two ids").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, skipped_hashes: ["agent-a"] }, remove).ok, "a skipped id").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, update_hashes: ["agent-a"] }, remove).ok, "a competing acknowledgement").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, stored: { id: "agent-a" } }, remove).ok, "a stored row").toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, op: "rotateKey" }, remove).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ ...body, error: null }, remove).ok).toBe(false);
  });

  test("the refusals this client treats as no-write for remove are exactly these pairs", () => {
    expect(KNOWN_NO_WRITE.filter((pair) => pair.verbs.includes("remove")).map(({ status, code }) => `${status} ${code}`).sort()).toEqual([
      "400 invalid_agent_id",
      "401 authentication required",
      "403 forbidden",
      "404 agent_not_found",
      "409 stored_row_changed",
    ]);
  });
});

describe("the creation success shapes", () => {  const now = new Date("2026-01-02T03:04:05.000Z").toISOString();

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

  test("the machine-client mode alone carries the headless runtime, and requires it", () => {
    const command = { op: "insertAgent", id: "mcp-a", mode: "mcpClient", publicKey: KEY } as const;
    const stored = {
      id: "mcp-a", name: "mcp-a", displayName: "mcp-a", type: "agent", kind: "agent",
      status: "active", admin: false, defaultTrustTier: "unverified", publicKey: KEY,
      runtime: "headless", createdAt: now, updatedAt: now, originatorInstanceId: null,
    };
    const body = { op: "insertAgent", effect: "inserted", inserted_hashes: ["mcp-a"], skipped_hashes: [], stored };
    expect(verifyAgentAdminMutationBody(body, command).ok).toBe(true);
    for (const bad of [{ runtime: undefined }, { runtime: "openclaw" }, { runtime: null }, { role: "agent" }]) {
      const candidate: Record<string, unknown> = { ...stored, ...bad };
      if (bad.runtime === undefined) delete candidate.runtime;
      expect(verifyAgentAdminMutationBody({ ...body, stored: candidate }, command).ok, JSON.stringify(bad)).toBe(false);
    }
    const ordinary = { op: "insertAgent", id: "mcp-a", mode: "ordinary", publicKey: KEY } as const;
    expect(verifyAgentAdminMutationBody(body, ordinary).ok, "another mode refuses the runtime").toBe(false);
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

describe("an IdP principal create over the administrator command", () => {
  const now = new Date("2026-01-02T03:04:05.000Z").toISOString();
  const command = { op: "insertIdpPrincipal", id: "agent-a", kind: "human", idpProvider: "github", idpSubject: "octocat" } as const;
  const row = {
    id: "agent-a", name: "agent-a", displayName: "agent-a", kind: "human", type: "human",
    status: "active", publicKey: "idp:github:octocat", admin: false, defaultTrustTier: "endorsed",
    createdAt: now, updatedAt: now, originatorInstanceId: null,
  };
  const body = {
    op: "insertIdpPrincipal", effect: "inserted", inserted_hashes: ["agent-a"], skipped_hashes: [], stored: row,
  };

  test("the prepare answer names no mode and no version", () => {
    const prepare = { op: "prepare", id: "agent-a", for: "idpPrincipal" } as const;
    const answer = { op: "prepare", for: "idpPrincipal", id: "agent-a", protocol: 1, mode: null, version: null };
    expect(verifyAgentPrepareBody(answer, prepare)).toEqual({ verdict: "prepared", mode: null, version: null });
    expect(verifyAgentPrepareBody({ ...answer, mode: "ordinary" }, prepare).verdict).toBe("invalid");
    expect(verifyAgentPrepareBody({ ...answer, version: "1" }, prepare).verdict).toBe("invalid");
  });

  test("the success body is the exact inserted row", () => {
    expect(verifyAgentAdminMutationBody(body, command).ok).toBe(true);
  });

  test("each stored field changed once is not this command's row", () => {
    const changes: Array<[string, unknown]> = [
      ["id", "agent-b"], ["name", "other"], ["displayName", "other"], ["kind", "agent"], ["type", "agent"],
      ["status", "deactivated"], ["publicKey", "idp:github:other"], ["admin", true],
      ["defaultTrustTier", "unverified"], ["updatedAt", "2026-01-01"], ["createdAt", "2026-01-01"],
    ];
    for (const [field, value] of changes) {
      const stored = { ...row, [field]: value };
      expect(verifyAgentAdminMutationBody({ ...body, stored }, command).ok, field).toBe(false);
    }
    // Home is any non-empty string: the server stamps its own instance id.
    for (const bad of ["", 7]) {
      expect(verifyAgentAdminMutationBody({ ...body, stored: { ...row, originatorInstanceId: bad } }, command).ok, `home ${String(bad)}`).toBe(false);
    }
    for (const extra of ["role", "runtime"]) {
      expect(verifyAgentAdminMutationBody({ ...body, stored: { ...row, [extra]: null } }, command).ok, extra).toBe(false);
    }
    for (const field of Object.keys(row)) {
      const stored: Record<string, unknown> = { ...row };
      delete stored[field];
      expect(verifyAgentAdminMutationBody({ ...body, stored }, command).ok, field).toBe(false);
    }
  });

  test("the acknowledgement is exactly this id and this effect, with a stored row", () => {
    for (const bad of [
      { ...body, stored: undefined }, { ...body, stored: null }, { ...body, stored: [row] }, { ...body, stored: "agent-a" },
      { ...body, inserted_hashes: ["agent-b"] }, { ...body, inserted_hashes: ["agent-a", "agent-a"] },
      { ...body, skipped_hashes: ["agent-a"] }, { ...body, update_hashes: [] },
      { ...body, effect: "updated" }, { ...body, op: "insertAgent" },
    ]) {
      expect(verifyAgentAdminMutationBody(bad, command).ok).toBe(false);
    }
  });

  test("the refusals this client treats as no-write for insertIdpPrincipal are exactly these pairs", () => {
    const pairs = KNOWN_NO_WRITE.filter((entry) => entry.verbs.includes("insertIdpPrincipal"))
      .map((entry) => `${entry.status} ${entry.code}`).sort();
    expect(pairs).toEqual([
      "400 invalid_idp_identity", "401 authentication required", "403 forbidden", "409 agent_already_exists",
      "409 stored_row_changed", "503 agent_lock_unavailable",
    ]);
    expect(isServerRefusalCode("invalid_idp_identity"), "the new code is in the diagnostic vocabulary").toBe(true);
  });

  test("the command sent is the closed five-key body, and its row is the stored row", async () => {
    const restore = simulateProvableInstances();
    const bodies: unknown[] = [];
    const send = spyOn(globalThis, "fetch").mockImplementation((async (url: any, init?: RequestInit) => {
      expect(String(url)).toBe("http://127.0.0.1:29926/AgentAdminMutation");
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(body);
    }) as typeof fetch);
    try {
      const outcome = await insertIdpPrincipalViaAdminMutation(
        { httpUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925", adminUser: "admin", adminPass: "test" },
        { id: "agent-a", kind: "human", idpProvider: "github", idpSubject: "octocat" },
      );
      expect(outcome).toEqual({ kind: "inserted", stored: row });
      expect(bodies).toEqual([
        { op: "insertIdpPrincipal", id: "agent-a", kind: "human", idpProvider: "github", idpSubject: "octocat" },
      ]);
    } finally {
      send.mockRestore();
      restore();
    }
  });
});

describe("a printed flair principal command", () => {
  for (const [name, httpUrl, opsUrl, adminUser, id, command] of [
    ["a local instance", "http://127.0.0.1:29926", "http://127.0.0.1:29925/", "admin", "alice",
      "flair principal recheck --ops-port 29925 --admin-user admin --admin-pass-file '<path>' -- alice"],
    ["an operations port that the URL leaves out", "http://127.0.0.1:81", "http://127.0.0.1:80/", "admin", "alice",
      "flair principal recheck --ops-port 80 --admin-user admin --admin-pass-file '<path>' -- alice"],
    ["a remote instance", "https://hub.example:9002/", "https://hub.example:9001/", "hub-admin", "alice",
      "flair principal recheck --instance https://hub.example:9002 --admin-user hub-admin --admin-pass-file '<path>' -- alice"],
    ["a name with a quote and an id that starts with a dash", "http://127.0.0.1:29926", "http://127.0.0.1:29925", "o'brien $HOME", "-alice",
      "flair principal recheck --ops-port 29925 --admin-user 'o'\\''brien $HOME' --admin-pass-file '<path>' -- -alice"],
    ["a name that starts with a dash", "http://127.0.0.1:29926", "http://127.0.0.1:29925/", "-v", "alice",
      "flair principal recheck --ops-port 29925 --admin-user=-v --admin-pass-file '<path>' -- alice"],
    ["a name that starts with a dash and has a blank", "http://127.0.0.1:29926", "http://127.0.0.1:29925/", "-ops admin", "alice",
      "flair principal recheck --ops-port 29925 --admin-user='-ops admin' --admin-pass-file '<path>' -- alice"],
    ["a remote instance with an IPv6 address", "https://[2001:db8::1]:8443/", "https://[2001:db8::1]:8442/", "hub-admin", "alice",
      "flair principal recheck --instance 'https://[2001:db8::1]:8443' --admin-user hub-admin --admin-pass-file '<path>' -- alice"],
    ["an id with a blank", "http://127.0.0.1:29926", "http://127.0.0.1:29925/", "admin", "a b",
      "flair principal recheck --ops-port 29925 --admin-user admin --admin-pass-file '<path>' -- 'a b'"],
  ] as const) {
    test(`names the instance, the administrator and a place for the password file: ${name}`, () => {
      expect(principalCommandFor("recheck", id, recoveryHint({ httpUrl, opsUrl, adminUser }))).toBe(command);
    });
  }

  test("an operations port that the shell would change is quoted", () => {
    expect(principalCommandFor("disable", "alice", { remote: false, target: "29925; id", adminUser: "admin" }))
      .toBe("flair principal disable --ops-port '29925; id' --admin-user admin --admin-pass-file '<path>' -- alice");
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
      for (const code of ["agent_busy", "agent_write_unavailable", "write_outcome_unknown"]) {
        expect(isKnownNoWrite(op, 503, code)).toBe(false);
      }
      // R6: the two pre-staging lock/roster refusals are no-write for a create.
      for (const code of ["agent_lock_unavailable", "principal_roster_unreadable"]) {
        expect(isKnownNoWrite(op, 503, code)).toBe(op === "insertAgent");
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

  /**
   * Record every request, then answer it: prepare and rotateKey as the
   * administrator command, the read-back as the ops API, and anything else (the
   * signed GET that verifies the new key) with the agent's id.
   */
  function server(scenario: Scenario): { sent: any[] } {
    const sent: any[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
      const url = String(input);
      const request = { url, method: init?.method ?? "GET", body: init?.body ?? null };
      sent.push(request);
      const body = request.body === null ? null : JSON.parse(String(request.body));
      request.body = body;
      if (url.endsWith("/AgentAdminMutation")) {
        if (body?.op === "prepare") return scenario.prepare();
        if (body?.op === "rotateKey") {
          lastRotateKey = body.publicKey;
          return scenario.rotate ? scenario.rotate(body) : json(200, okRotate(body));
        }
      }
      if (body?.operation === "search_by_value") {
        return scenario.readback
          ? scenario.readback(lastRotateKey)
          : json(200, [{ id: ID, publicKey: lastRotateKey }]);
      }
      return json(200, { id: ID, name: ID });
    }) as typeof fetch);
    restoreFetch = () => spy.mockRestore();
    return { sent };
  }

  const currentPath = (): string => join(keysDir, `${ID}.key`);
  const backups = (): string[] => readdirSync(keysDir).filter((name) => name.includes(".bak.")).map((name) => join(keysDir, name));
  const stagedFiles = (): string[] => readdirSync(keysDir).filter((name) => name.includes(".tmp-")).map((name) => join(keysDir, name));
  /** The public key the staged file's seed mints. */
  const stagedPublicKey = (path: string): string =>
    Buffer.from(nacl.sign.keyPair.fromSeed(readFileSync(path)).publicKey).toString("base64url");

  const VERSION = "7341.25";
  const COMMAND_URL = `http://127.0.0.1:${HTTP_PORT}/AgentAdminMutation`;
  const prepareRequest = { url: COMMAND_URL, method: "POST", body: { op: "prepare", id: ID, for: "rotateKey" } };
  /** The one rotation request, carrying the prepared version and the public key of the seed at `path`. */
  const rotateRequest = (path: string) => ({
    url: COMMAND_URL, method: "POST",
    body: { op: "rotateKey", id: ID, expectedVersion: VERSION, publicKey: stagedPublicKey(path) },
  });
  const readbackRequest = {
    url: `http://127.0.0.1:${OPS_PORT}/`, method: "POST",
    body: {
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_value: ID, get_attributes: ["id", "publicKey"],
    },
  };
  const signedGet = { url: `http://127.0.0.1:${HTTP_PORT}/Agent/${ID}`, method: "GET", body: null };

  let lastRotateKey = "";
  function okRotate(sent: any): Record<string, unknown> {
    return {
      op: "rotateKey", effect: "updated", update_hashes: [ID], skipped_hashes: [],
      stored: { id: ID, publicKey: sent.publicKey, updatedAt: "2026-01-02T03:04:05.000Z" },
    };
  }

  /** Run the real command in this process; a case that reaches process.exit fails here. */
  async function runRotate(
    ports = ["--ops-port", OPS_PORT, "--port", HTTP_PORT],
    writtenKeysDir = keysDir,
    adminUser = "admin",
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.map((a) => String(a)).join(" "));
    });
    const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map((a) => String(a)).join(" "));
    });
    const origExit = process.exit;
    const savedExitCode = process.exitCode ?? 0;
    process.exitCode = 0;
    // Recorded here: the command's own catch can swallow the thrown error.
    const forcedExits: Array<number | undefined> = [];
    process.exit = ((code?: number) => {
      forcedExits.push(code);
      throw new Error(`process.exit(${code ?? 0})`);
    }) as typeof process.exit;
    let code = 0;
    try {
      await program.parseAsync([
        "agent", "rotate-key", ID,
        ...ports,
        "--admin-pass", "throwaway-admin-pass-not-a-secret",
        "--admin-user", adminUser,
        "--keys-dir", writtenKeysDir,
      ], { from: "user" });
    } catch (err: unknown) {
      if (forcedExits.length === 0) throw err;
    } finally {
      process.exit = origExit;
      // A path that prints, sets exitCode and returns reports 1 here; an unset
      // exit code is a success.
      code = typeof process.exitCode === "number" ? process.exitCode : 0;
      process.exitCode = savedExitCode;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(forcedExits, `the command returned instead of calling process.exit: ${stderr.join("\n")}`).toEqual([]);
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  beforeEach(() => {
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
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("a port pair that is not two valid ports is refused before the rotation lock, a request and a key file", async () => {
    const { sent } = server({ prepare: prepared });
    // A lock left behind: a run that got as far as the lock would report it instead.
    writeFileSync(join(keysDir, `${ID}.rotate-key.lock`), "999999 2026-01-02T03:04:05.000Z host-a\n");
    const before = readdirSync(keysDir).sort();
    const savedOpsPort = process.env.FLAIR_OPS_PORT;
    delete process.env.FLAIR_OPS_PORT;
    try {
      for (const [ports, state] of [
        [["--port", "1"], "the resolved operations port 0"],
        ...["70000", "0", "-1", "nonsense", "1.5", "65535.000000000001"].map(
          (port) => [["--port", port, "--ops-port", OPS_PORT], `the supplied --port value "${port}"`] as const,
        ),
        [["--port", "11912", "--ops-port", "11911.0000000000001"], 'the supplied --ops-port value "11911.0000000000001"'],
      ] as const) {
        const result = await runRotate([...ports]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(`${state} is not an integer from 1 to 65535`);
        expect(result.stderr).not.toContain("an existing lock");
      }
    } finally {
      if (savedOpsPort !== undefined) process.env.FLAIR_OPS_PORT = savedOpsPort;
    }
    expect(sent).toEqual([]);
    expect(readdirSync(keysDir).sort()).toEqual(before);
  }, 20_000);

  test("an untyped 404 or 405, or a 400 invalid_agent_command, to the preparation prints the upgrade message and generates no key", async () => {
    const genSpy = spyOn(nacl.sign, "keyPair");
    try {
      for (const prepare of [
        () => new Response("not found", { status: 404 }),
        () => new Response("method not allowed", { status: 405 }),
        () => json(400, { error: "invalid_agent_command" }),
      ]) {
        const before = readdirSync(keysDir).sort();
        restoreFetch?.();
        const { sent } = server({ prepare });
        const result = await runRotate();
        expect(sent).toEqual([prepareRequest]);
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain("Upgrade the instance to a server that has it");
        expect(result.stderr).toContain("preparation for key rotation");
        expect(result.stderr).toContain("No key was generated, backed up or updated.");
        expect(result.stdout).not.toContain("Generating new keypair");
        expect(readdirSync(keysDir).sort()).toEqual(before);
        expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 7))).toBe(true);
      }
      expect(genSpy.mock.calls.length, "an upgrade answer generated a keypair").toBe(0);
    } finally {
      genSpy.mockRestore();
    }
  });

  /**
   * With a current key, a refusal, an unconfirmed answer, a stopped send or a
   * failed read-back after staging exits 1, reports no success and keeps, and names, the current key, its backup and the
   * staged key. When Flair may hold the new public key it prints that key to compare. If another key is stored, the
   * staged file may go at once after a confirmed update, and only after a later rotation otherwise. When Flair does not
   * hold the new key, the one remedy is to delete the staged file. Each command is a whole line. Returns the staged path.
   */
  function expectKept(result: { code: number; stdout: string; stderr: string }, seed: Buffer, mayHold: boolean | "confirmed", adminUser = "admin"): string {
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Public key updated");
    expect(result.stdout).not.toContain("Key rotation complete");
    expect(readFileSync(currentPath()).equals(seed), "the current key is byte-identical").toBe(true);
    const saved = backups();
    expect(saved, "exactly one backup").toHaveLength(1);
    expect(readFileSync(saved[0]).equals(seed), "the backup holds the old seed").toBe(true);
    const staged = stagedFiles();
    expect(staged, "exactly one staged key").toHaveLength(1);
    for (const path of [staged[0], currentPath(), saved[0]]) expect(result.stderr).toContain(path);
    const compare =
      `Set FLAIR_ADMIN_USER to '${adminUser}' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN. ` +
      `Then, while no other rotation of '${ID}' runs, read the stored public key from the server this rotation used:\n` +
      `  FLAIR_URL=http://127.0.0.1:${HTTP_PORT}/ FLAIR_OPS_TARGET=http://127.0.0.1:${OPS_PORT}/ flair agent show -- ${ID}\n` +
      `If it is ${stagedPublicKey(staged[0])}, move the new private key into place:\n` +
      `  mv -- '${staged[0]}' '${currentPath()}'\n` +
      `  chmod -- 600 '${currentPath()}'\n`;
    const discard = `Flair did not take the new public key, so delete the staged file:\n  rm -- '${staged[0]}'`;
    expect(result.stderr).toContain(mayHold ? compare : discard);
    expect(result.stderr.split("\n"), "the command ends its line").toContain(`  rm -- '${staged[0]}'`);
    if (mayHold) expectOtherKeyRemedy(result.stderr, staged[0], mayHold === "confirmed");
    else expect(result.stderr).not.toContain("If it is another key");
    expect(result.stderr).not.toContain(mayHold ? "did not take" : "mv -- ");
    return staged[0];
  }

  /** What the message says about another stored key: exactly one of the two remedies. */
  function expectOtherKeyRemedy(stderr: string, stagedPath: string, confirmed: boolean): void {
    const remove = `delete the staged file:\n  rm -- '${stagedPath}'`;
    const replaced = `If it is another key, a later change has replaced the new one, so ${remove}`;
    const pending =
      `If it is another key, keep the staged file until a later rotation of '${ID}' has completed, because this one can still ` +
      `take effect until then. If none has, rotate again. Then ${remove}`;
    expect(stderr).toContain(confirmed ? replaced : pending);
    expect(stderr).not.toContain(confirmed ? "rotate again" : "has replaced the new one");
  }

  const prepared = (): Response => json(200, { op: "prepare", for: "rotateKey", id: ID, protocol: 1, mode: null, version: VERSION });

  /** Scenarios without a confirmed rotation and their expected diagnostics. */
  const unconfirmed: Array<[string, (body: any) => Response, string[]]> = [
    ["a refusal", () => json(409, { error: "stored_row_changed" }), ["the server refused the rotation (HTTP 409 stored_row_changed)"]],
    [
      "an unknown-outcome answer (a typed 503)",
      () => json(503, { error: "write_outcome_unknown", remedy: "inspect then recheck" }),
      ["could not confirm", "HTTP 503 write_outcome_unknown", "recheck"],
    ],
    [
      "a simulated transport failure",
      () => { throw new TypeError("simulated transport failure"); },
      ["the rotation command's outcome is not confirmed", "recheck"],
    ],
    ["a redirect", () => new Response("", { status: 302, headers: { Location: "/elsewhere" } }), ["HTTP 302 redirect", "recheck"]],
    ["a malformed success", () => json(200, { op: "rotateKey" }), ["a malformed success answer", "recheck"]],
    ["an answer that makes the client throw", () => undefined as unknown as Response, [`key rotation for '${ID}' failed: `]],
  ];
  /** Otherwise valid successes whose acknowledgement is not exactly this one id with no skip. */
  for (const [label, acknowledgement] of [
    ["a duplicate id", { update_hashes: [ID, ID] }],
    ["an additional id", { update_hashes: [ID, "agent-b"] }],
    ["a nested id", { update_hashes: [[ID]] }],
    ["no skipped_hashes", { skipped_hashes: undefined }],
    ["an unrelated skipped id", { skipped_hashes: ["agent-b"] }],
  ] as const) {
    unconfirmed.push([
      `a success acknowledging ${label}`,
      (body) => json(200, { ...okRotate(body), ...acknowledgement }),
      ["a malformed success answer", "recheck"],
    ]);
  }
  for (const [label, rotate, says] of unconfirmed) {
    test(`${label} to the rotation keeps and names the files, reports no success and sends nothing more`, async () => {
      const { sent } = server({ prepare: prepared, rotate });
      const seed = readFileSync(currentPath());
      const result = await runRotate();
      const staged = expectKept(result, seed, label !== "a refusal");
      for (const text of says) expect(result.stderr).toContain(text);
      expect(sent).toEqual([prepareRequest, rotateRequest(staged)]);
    });
  }

  test("the check command names the administrator this rotation used, and never the password", async () => {
    server({ prepare: prepared, rotate: () => json(503, { error: "write_outcome_unknown" }) });
    const seed = readFileSync(currentPath());
    const result = await runRotate(undefined, undefined, "ops-admin");
    expectKept(result, seed, true, "ops-admin");
    expect(result.stdout + result.stderr).not.toContain("throwaway-admin-pass-not-a-secret");
  });

  test("a throw before staging reports that no update was sent, and a throw after the rename names the replaced key", async () => {
    const { sent } = server({ prepare: prepared });
    const seed = readFileSync(currentPath());
    const genSpy = spyOn(nacl.sign, "keyPair").mockImplementation((() => {
      throw new Error("key generation fixture failure");
    }) as unknown as typeof nacl.sign.keyPair);
    try {
      const result = await runRotate();
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("key generation fixture failure. No update was sent and the current key was not replaced.");
      expect(sent).toEqual([prepareRequest]);
      expect(readdirSync(keysDir)).toEqual([`${ID}.key`]);
      expect(readFileSync(currentPath()).equals(seed)).toBe(true);
    } finally {
      genSpy.mockRestore();
    }
    // The pause's marker cannot be written in a directory that does not exist.
    process.env.FLAIR_TEST_ROTATE_KEY_PAUSE = join(home, "missing", "pause");
    try {
      const result = await runRotate();
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("Key rotation complete");
      expect(result.stderr).toContain(`The private key at ${currentPath()} was already replaced. The old key backup is ${backups()[0]}.`);
      expect(readFileSync(backups()[0]).equals(seed)).toBe(true);
      expect(stagedPublicKey(currentPath())).toBe(lastRotateKey);
      expect(existsSync(join(keysDir, `${ID}.rotate-key.lock`)), "the lock is released").toBe(false);
    } finally {
      delete process.env.FLAIR_TEST_ROTATE_KEY_PAUSE;
    }
  });

  test("an instance that is no longer proven after preparation is sent no rotation, and the files are kept and named", async () => {
    const io = provableLoopbackIo();
    let listed = true;
    resetCommandInstanceGuards({ env: {}, io: { ...io, run: (file, args) => (listed ? io.run!(file, args) : "") } });
    const { sent } = server({ prepare: () => { listed = false; return prepared(); } });
    const seed = readFileSync(currentPath());
    const result = await runRotate();
    expectKept(result, seed, false);
    expect(result.stderr).toContain("the key rotation request was not sent");
    expect(sent).toEqual([prepareRequest]);
  });

  test("a confirmed rotation replaces the key and prints exactly one updated line", async () => {
    const { sent } = server({ prepare: prepared });
    const result = await runRotate();
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.split("Public key updated in Flair").length - 1, "one updated line").toBe(1);
    expect(result.stdout).toContain("Key rotation complete");
    expect(readFileSync(currentPath()).equals(Buffer.alloc(32, 7))).toBe(false);
    expect(sent).toEqual([prepareRequest, rotateRequest(currentPath()), readbackRequest, signedGet]);
  });

  for (const [label, readback, says] of [
    ["returns another key", () => json(200, [{ id: ID, publicKey: "B".repeat(43) }]), "does not match the new key"],
    ["is answered 503", () => new Response("read unavailable", { status: 503 }), "reading the Agent row back failed"],
  ] as const) {
    test(`a read-back that ${label} keeps and names the files and reports no success`, async () => {
      const { sent } = server({ prepare: prepared, readback });
      const seed = readFileSync(currentPath());
      const result = await runRotate();
      const staged = expectKept(result, seed, "confirmed");
      expect(result.stderr).toContain(says);
      expect(sent).toEqual([prepareRequest, rotateRequest(staged), readbackRequest]);
    });
  }

  test("a failed rename after a verified update says that another stored key is a later change", async () => {
    // A directory with an entry appears at the key's path during the read-back: the rename onto it fails.
    server({
      prepare: prepared,
      readback: () => {
        rmSync(currentPath());
        mkdirSync(join(currentPath(), "entry"), { recursive: true });
        return json(200, [{ id: ID, publicKey: lastRotateKey }]);
      },
    });
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`the update was verified, but replacing ${currentPath()} failed (`);
    expect(stagedFiles(), "the staged key is kept").toHaveLength(1);
    expectOtherKeyRemedy(result.stderr, stagedFiles()[0], true);
  });

  test("a rotation with no current key says there was no key at that path", async () => {
    rmSync(currentPath());
    const { sent } = server({
      prepare: prepared,
      rotate: () => json(409, { error: "stored_row_changed" }),
    });
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Public key updated");
    expect(result.stdout).not.toContain("Key rotation complete");
    expect(result.stderr).toContain(`No key existed at ${currentPath()} before this rotation, so this run made no backup.`);
    expect(result.stderr).not.toContain("is unchanged");
    expect(backups(), "no backup was written").toEqual([]);
    expect(existsSync(currentPath()), "the current key is still absent").toBe(false);
    const staged = stagedFiles();
    expect(staged, "one staged key").toHaveLength(1);
    expect(result.stderr).toContain(staged[0]);
    expect(sent).toEqual([prepareRequest, rotateRequest(staged[0])]);
  });

  test("a redirect answered to the preparation sends nothing else", async () => {
    const { sent } = server({ prepare: () => new Response("", { status: 302, headers: { Location: "/apparently-ok" } }) });
    const seed = readFileSync(currentPath());
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Generating new keypair");
    expect(result.stderr).toContain("could not confirm that the preparation read for principal");
    expect(result.stderr).toContain("succeeded (HTTP 302 redirect)");
    expect(result.stderr).toContain("No key was generated, backed up or updated.");
    expect(sent).toEqual([prepareRequest]);
    expect(readFileSync(currentPath()).equals(seed)).toBe(true);
    expect(backups()).toEqual([]);
    expect(stagedFiles()).toEqual([]);
  });

  test("a preparation that is not sent says that no key was generated, and generates none", async () => {
    resetCommandInstanceGuards({ env: {}, io: { ...provableLoopbackIo(), run: () => "" } });
    const { sent } = server({ prepare: prepared });
    const before = readdirSync(keysDir).sort();
    const result = await runRotate();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("the preparation request was not sent");
    expect(result.stderr).toContain("No key was generated, backed up or updated.");
    expect(sent).toEqual([]);
    expect(readdirSync(keysDir).sort()).toEqual(before);
  });

  test("an empty --keys-dir fails before a request and leaves the current directory alone", async () => {
    const { sent } = server({ prepare: prepared });
    const savedCwd = process.cwd();
    chmodSync(home, 0o755);
    process.chdir(home);
    try {
      await expect(runRotate(undefined, "")).rejects.toThrow("ENOENT");
    } finally {
      process.chdir(savedCwd);
    }
    expect(sent).toEqual([]);
    expect(statSync(home).mode & 0o777).toBe(0o755);
    expect(readdirSync(home)).toEqual(["keys"]);
  });

  test("a relative --keys-dir is printed as an absolute path", async () => {
    server({ prepare: prepared, rotate: () => json(409, { error: "stored_row_changed" }) });
    const savedCwd = process.cwd();
    process.chdir(home);
    try {
      const absolute = join(process.cwd(), "keys");
      const result = await runRotate(undefined, "keys");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`The current private key ${join(absolute, `${ID}.key`)} is unchanged.`);
      expect(result.stderr).toContain(`delete the staged file:\n  rm -- '${absolute}/`);
    } finally {
      process.chdir(savedCwd);
    }
  });

  test("a relative --keys-dir with `..` is created as written, and the message prints the path without it", async () => {
    // `detour` does not exist yet. Written as given, the path needs it, so it is created; resolved, it would not be.
    server({ prepare: prepared, rotate: () => json(409, { error: "stored_row_changed" }) });
    const savedCwd = process.cwd();
    process.chdir(home);
    try {
      const absolute = join(process.cwd(), "keys");
      const result = await runRotate(undefined, "detour/../keys");
      expect(result.code).toBe(1);
      expect(existsSync(join(home, "detour"))).toBe(true);
      expect(result.stderr).toContain(`The current private key ${join(absolute, `${ID}.key`)} is unchanged.`);
      expect(result.stderr).toContain(`delete the staged file:\n  rm -- '${absolute}/`);
    } finally {
      process.chdir(savedCwd);
    }
  });

  for (const code of ["surface_principal_dormant", "principal_policy_invalid"] as const) {
    test(`a prepare refused 403 ${code} blames neither party and generates no key`, async () => {
      const genSpy = spyOn(nacl.sign, "keyPair");
      try {
        const { sent } = server({ prepare: () => json(403, { error: code }) });
        const result = await runRotate();
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(`(HTTP 403 ${code})`);
        expect(result.stderr).toContain("no key was generated, backed up or updated");
        expect(result.stderr).toContain(`This code can refer to the calling administrator or to '${ID}'.`);
        expect(result.stderr).not.toContain("has a stored kind that may not act");
        expect(result.stdout).not.toContain("Generating new keypair");
        expect(genSpy.mock.calls.length, "a refused prepare generated a keypair").toBe(0);
        expect(sent).toEqual([prepareRequest]);
      } finally {
        genSpy.mockRestore();
      }
    });
  }
});

// ─── flair#3489 slice 2d: the repeated prepare, the destination check, not sent ──

const LOOPBACK_TARGET = { httpUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925", adminUser: "admin", adminPass: "test" };
const REMOTE_TARGET = { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925", adminUser: "admin", adminPass: "test" };

/** A prepare answer the fixture script can hand back, and the requests it captured. */
function prepareServer(script: Array<() => Response>): { bodies: Array<Record<string, unknown>>; send: ReturnType<typeof spyOn> } {
  const bodies: Array<Record<string, unknown>> = [];
  const send = spyOn(globalThis, "fetch").mockImplementation((async (_input: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const answer = script.shift();
    if (answer === undefined) throw new Error("the fixture ran out of answers");
    return answer();
  }) as typeof fetch);
  return { bodies, send };
}

const prepared = (mode: "bootstrap" | "ordinary" = "ordinary") =>
  () => new Response(JSON.stringify({ op: "prepare", for: "agentAdd", id: "agent-a", protocol: 1, mode, version: null }),
    { status: 200, headers: { "content-type": "application/json" } });
const upgrade = () => new Response("", { status: 404 });

describe("the post-deployment prepare repeats while an old worker may answer", () => {
  const clock = () => {
    let t = 1_000;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  test("an untyped 404, an untyped 405 and a typed invalid command are each followed by a success", async () => {
    const restore = simulateProvableInstances();
    try {
      for (const first of [
        () => new Response("", { status: 404 }),
        () => new Response("", { status: 405 }),
        () => new Response(JSON.stringify({ error: "invalid_agent_command" }), { status: 400, headers: { "content-type": "application/json" } }),
      ]) {
        const { bodies, send } = prepareServer([first, prepared()]);
        try {
          expect(await prepareAgentCreationAfterDeployment(LOOPBACK_TARGET, "agent-a", clock())).toEqual({ kind: "prepared", mode: "ordinary", version: null });
          expect(bodies.map((b) => [b.op, b.for])).toEqual([["prepare", "agentAdd"], ["prepare", "agentAdd"]]);
        } finally {
          send.mockRestore();
        }
      }
    } finally {
      restore();
    }
  });

  test("a closed connection, a 503 and a malformed body are each followed by a success", async () => {
    const restore = simulateProvableInstances();
    try {
      for (const first of [
        () => { throw new TypeError("connection closed"); },
        () => new Response("", { status: 503 }),
        () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
      ]) {
        const { bodies, send } = prepareServer([first as () => Response, prepared("bootstrap")]);
        try {
          expect(await prepareAgentCreationAfterDeployment(LOOPBACK_TARGET, "agent-a", clock())).toEqual({ kind: "prepared", mode: "bootstrap", version: null });
          expect(bodies).toHaveLength(2);
        } finally {
          send.mockRestore();
        }
      }
    } finally {
      restore();
    }
  });

  test("a server that never has the command is asked 31 times, then reported", async () => {
    const restore = simulateProvableInstances();
    try {
      const { bodies, send } = prepareServer(Array.from({ length: 31 }, () => upgrade));
      try {
        expect(await prepareAgentCreationAfterDeployment(LOOPBACK_TARGET, "agent-a", clock())).toEqual({ kind: "upgrade_required" });
        expect(bodies).toHaveLength(31);
      } finally {
        send.mockRestore();
      }
    } finally {
      restore();
    }
  });

  test("a 401 and a destination refusal are not repeated", async () => {
    const restore = simulateProvableInstances();
    try {
      for (const [target, first] of [
        [LOOPBACK_TARGET, () => new Response(JSON.stringify({ error: "authentication required" }), { status: 401, headers: { "content-type": "application/json" } })],
      ] as const) {
        const { bodies, send } = prepareServer([first]);
        const time = clock();
        try {
          expect(await prepareAgentCreationAfterDeployment(target, "agent-a", time)).toEqual({ kind: "refused", status: 401, code: "authentication required" });
          expect(bodies).toHaveLength(1);
          expect(time.now(), "it returned without a pause").toBe(1_000);
        } finally {
          send.mockRestore();
        }
      }
      const refused = prepareServer([prepared()]);
      const time = clock();
      try {
        expect((await prepareAgentCreationAfterDeployment(REMOTE_TARGET, "agent-a", time)).kind).toBe("not_sent");
        expect(refused.bodies).toEqual([]);
        // Nothing reaches the server either way: only the clock shows a repeat.
        expect(time.now(), "it returned without a pause").toBe(1_000);
      } finally {
        refused.send.mockRestore();
      }
    } finally {
      restore();
    }
  });
});

describe("the destination check says which of its four refusals applies", () => {
  test("http to a non-loopback host, two hosts, a path prefix and a loopback host that is not 127.0.0.1", () => {
    const good = { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925", adminUser: "admin", adminPass: "test" };
    expect(creationDestinationProblem(good, PROVISIONED_ADMIN_SOURCE)).toBeNull();

    const http = creationDestinationProblem({ ...good, httpUrl: "http://host-a.example" }, "--admin-pass");
    expect(http?.guardRefusal).toBe(true);
    expect(http?.text).toContain("is not a loopback address and does not use https");

    const twoHosts = creationDestinationProblem({ ...good, opsUrl: "https://host-b.example:9925" }, "--admin-pass");
    expect(twoHosts?.guardRefusal).toBe(true);
    expect(twoHosts?.text).toContain("is not on the HTTP endpoint's host");

    const path = creationDestinationProblem({ ...good, httpUrl: "https://host-a.example/flair" }, "--admin-pass");
    expect(path).toEqual({ text: "agent creation requires a served origin without a path prefix.", guardRefusal: false });

    const loopback = creationDestinationProblem(
      { httpUrl: "http://127.0.0.2:9926", opsUrl: "http://127.0.0.2:9925", adminUser: "admin", adminPass: "test" }, "--admin-pass");
    expect(loopback).toEqual({ text: "local recovery requires 127.0.0.1 for both HTTP and operations.", guardRefusal: false });
  });

  test("127.0.0.1 and localhost count as one host for the two endpoints, whichever names which", () => {
    for (const [httpHost, opsHost] of [["127.0.0.1", "localhost"], ["localhost", "127.0.0.1"]]) {
      const mixed = { httpUrl: `http://${httpHost}:9926`, opsUrl: `http://${opsHost}:9925`, adminUser: "admin", adminPass: "test" };
      expect(creationDestinationProblem(mixed, PROVISIONED_ADMIN_SOURCE)).toBeNull();
    }
  });
});

describe("a request that was not sent names why, apart from what to do", () => {
  test("the reason is the refusal's actor and state, and not its remedy", async () => {
    const restore = simulateProvableInstances();
    const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected send"));
    try {
      const outcome = await prepareAgentCreation(REMOTE_TARGET, "agent-a", "agentAdd");
      expect(outcome.kind).toBe("not_sent");
      if (outcome.kind !== "not_sent") return;
      expect(outcome.reason).toContain("the admin credential from ~/.flair/admin-pass");
      expect(outcome.reason).toContain("is not a loopback address");
      expect(outcome.reason).not.toContain("Give this command");
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      restore();
    }
  });
});

/**
 * A2 — two failures after the lock is taken, run through the packaged entry
 * point in its own process with stderr backed up: the message still arrives,
 * the process exits 1 and the lock is released.
 */
describe("flair agent rotate-key's exit path (A2)", () => {
  const ID = "agent-rotate-child";
  const ROOT = join(import.meta.dirname ?? __dirname, "..", "..");
  const CLI_PATH = join(ROOT, "dist", "cli-shim.cjs");

  /** A hook that proves a simulated host's instance pair, answers the two commands and backs up stderr at the first error. */
  function childHook(httpPort: string, opsPort: string, requestsPath: string, markerPath: string, failBackup: boolean): string {
    const io = provableLoopbackIo().run!;
    const guards = join(ROOT, "dist", "lib", "guarded-instance-fetch.js");
    return `
      import { resetCommandInstanceGuards } from ${JSON.stringify(guards)};
      import { setAgentKeyFileTestHooks } from ${JSON.stringify(join(ROOT, "dist", "lib", "agent-key-file.js"))};
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      // At the command's first error: write the marker, then queue 4,000,000
      // bytes on stderr ahead of the message, in the same tick.
      const report = console.error;
      console.error = (...args) => {
        if (String(args[0]).startsWith("Error: ") && !existsSync(${JSON.stringify(markerPath)})) {
          writeFileSync(${JSON.stringify(markerPath)}, "");
          process.stderr.write("f".repeat(4_000_000));
        }
        report(...args);
      };
      if (${failBackup}) setAgentKeyFileTestHooks({ writeSeedFile: () => { throw new Error("EIO: i/o error, write"); } });
      resetCommandInstanceGuards({ env: {}, io: { platform: "darwin", run(file, args) {
        if (file === ${JSON.stringify(LSOF_PATH)}) return ${JSON.stringify(io(LSOF_PATH, [`-iTCP:${httpPort},${opsPort}`]))};
        if (args.includes("lstart=")) return ${JSON.stringify(io(PS_PATH, ["lstart="]))};
        if (args.includes("command=")) return ${JSON.stringify(io(PS_PATH, ["command="]))};
        throw new Error("unexpected listener lookup");
      } } });
      globalThis.fetch = async (url, init) => {
        appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ url: String(url), body: init?.body }) + "\\n");
        const body = JSON.parse(init.body);
        if (body.op === "prepare") return Response.json({ op: "prepare", for: "rotateKey", id: body.id, protocol: 1, mode: null, version: "1" });
        if (body.op === "rotateKey") return Response.json({ error: "write_outcome_unknown", remedy: "inspect then recheck" }, { status: 503 });
        throw new Error("unexpected request");
      };
    `;
  }

  for (const failBackup of [false, true]) {
    test(`${failBackup ? "a backup failure" : "an unknown outcome"} delivers its message through a backed-up stderr, exits 1 and releases the lock`, async () => {
      await ensureCliBuild();
      // The staged key's path is printed as the filesystem resolves it (/private/var on macOS).
      const home = realpathSync(mkdtempSync(join(tmpdir(), "flair-3489-a2-")));
      try {
        const keysDir = join(home, "keys");
        mkdirSync(keysDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(keysDir, `${ID}.key`), Buffer.alloc(32, 9), { mode: 0o600 });
        const requestsPath = join(home, "requests.jsonl");
        writeFileSync(requestsPath, "");
        const hook = join(home, "hook.mjs");
        const markerPath = join(home, "first-error");
        writeFileSync(hook, childHook("11912", "11911", requestsPath, markerPath, failBackup));
        const env: Record<string, string> = { ...process.env } as Record<string, string>;
        for (const key of ["FLAIR_ADMIN_PASS", "FLAIR_AGENT_ID", "FLAIR_TOKEN", "FLAIR_KEY_DIR", "FLAIR_TEST_ROTATE_KEY_PAUSE"]) delete env[key];
        env.HOME = home;
        const child = spawn(nodeBin({ env, cwd: home }), [
          "--import", hook, CLI_PATH, "agent", "rotate-key", ID,
          "--ops-port", "11911", "--port", "11912",
          "--admin-pass", "throwaway-admin-pass-not-a-secret", "--admin-user", "admin",
          "--keys-dir", keysDir,
        ], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
        child.stdout.resume();
        // stderr is read only after the child's marker, written at its first error: a
        // process.exit there loses the message queued behind the 4,000,000 bytes.
        const deadline = Date.now() + 20_000;
        while (!existsSync(markerPath) && child.exitCode === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(existsSync(markerPath), "the child reached its first error").toBe(true);
        const chunks: Buffer[] = [];
        child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
        const code = await new Promise<number | null>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
          else child.on("close", (value) => resolve(value));
        });
        const stderr = Buffer.concat(chunks).toString("utf8");
        expect(code, stderr.slice(-800)).toBe(1);
        expect(existsSync(join(keysDir, `${ID}.rotate-key.lock`)), "the lock is released").toBe(false);
        expect(readFileSync(join(keysDir, `${ID}.key`)).equals(Buffer.alloc(32, 9)), "the current key is unchanged").toBe(true);
        const kept = (part: string): string[] => readdirSync(keysDir).filter((name) => name.includes(part)).map((name) => join(keysDir, name));
        const requests = readFileSync(requestsPath, "utf8").split("\n").filter(Boolean).map((line) => {
          const request = JSON.parse(line);
          return { ...request, body: JSON.parse(request.body) };
        });
        if (failBackup) {
          expect(stderr).toContain(`Error: could not back up the current key to ${join(keysDir, `${ID}.key.bak.`)}`);
          expect(stderr).toContain("EIO: i/o error, write. No update was sent; the current key is unchanged.");
          expect([...kept(".bak."), ...kept(".tmp-")]).toEqual([]);
          expect(requests.map((request) => request.body.op)).toEqual(["prepare"]);
          return;
        }
        expect(kept(".bak."), "one backup").toHaveLength(1);
        expect(kept(".tmp-"), "one staged key").toHaveLength(1);
        expect(stderr).toContain(`The old key backup is ${kept(".bak.")[0]}.`);
        expect(stderr).toContain(`The new private key is kept at ${kept(".tmp-")[0]}.`);
        expect(stderr).toContain(`flair principal recheck --ops-port 11911 --admin-user admin --admin-pass-file '<path>' -- ${ID}`);
        expect(requests.map((request) => request.body.op)).toEqual(["prepare", "rotateKey"]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }, 60_000);
  }
});

/** 2c-i: the machine-client insert and the key-bound removal as they leave the CLI. */
describe("the machine-client insert and the key-bound removal", () => {
  const now = new Date("2026-01-02T03:04:05.000Z").toISOString();
  const target = { httpUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925", adminUser: "admin", adminPass: "test" };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  test("the insert sends mode mcpClient and surfaces the answer's version", async () => {
    const restore = simulateProvableInstances();
    const sent: any[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return json(200, {
        op: "insertAgent", effect: "inserted", inserted_hashes: ["mcp-a"], skipped_hashes: [], version: "17",
        stored: {
          id: "mcp-a", name: "mcp-a", displayName: "mcp-a", type: "agent", kind: "agent",
          status: "active", admin: false, defaultTrustTier: "unverified", publicKey: "A".repeat(43),
          runtime: "headless", createdAt: now, updatedAt: now, originatorInstanceId: null,
        },
      });
    }) as typeof fetch);
    try {
      const outcome = await insertAgentViaAdminMutation(target, "mcp-a", "mcpClient", "A".repeat(43));
      expect(outcome.kind).toBe("inserted");
      expect(outcome.kind === "inserted" ? outcome.version : "missing").toBe("17");
      expect(sent).toEqual([{
        url: "http://127.0.0.1:29926/AgentAdminMutation",
        body: { op: "insertAgent", id: "mcp-a", mode: "mcpClient", publicKey: "A".repeat(43) },
      }]);
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  test("a body without a string version still confirms the row, with no version to bind", async () => {
    const restore = simulateProvableInstances();
    const spy = spyOn(globalThis, "fetch").mockImplementation((async () => json(200, {
      op: "insertAgent", effect: "inserted", inserted_hashes: ["mcp-a"], skipped_hashes: [],
      stored: {
        id: "mcp-a", name: "mcp-a", displayName: "mcp-a", type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: "A".repeat(43),
        runtime: "headless", createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    })) as unknown as typeof fetch);
    try {
      const outcome = await insertAgentViaAdminMutation(target, "mcp-a", "mcpClient", "A".repeat(43));
      expect(outcome.kind === "inserted" ? outcome.version : "missing").toBeNull();
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  test.each([
    [404, "no_such_route"],
    [400, "invalid_agent_command"],
    [408, "request_timeout"],
    [429, "too_many_requests"],
  ])("a removal answered HTTP %d %s, outside the closed refusals, is not a proven refusal", async (status, code) => {
    const restore = simulateProvableInstances();
    const spy = spyOn(globalThis, "fetch").mockImplementation((async () => json(status, { error: code })) as unknown as typeof fetch);
    try {
      expect((await removeAgentViaAdminMutation(target, "mcp-a", "9")).kind).toBe("unconfirmed");
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  test("the removal carries the expected key only when one was read", async () => {
    const restore = simulateProvableInstances();
    const sent: any[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return json(200, { op: "remove", effect: "deleted", deleted_hashes: ["mcp-a"], skipped_hashes: [], stored: null });
    }) as typeof fetch);
    try {
      expect(await removeAgentViaAdminMutation(target, "mcp-a", "9", "A".repeat(43))).toEqual({ kind: "deleted" });
      expect(await removeAgentViaAdminMutation(target, "mcp-a", "9")).toEqual({ kind: "deleted" });
      expect(sent.map((request) => request.body)).toEqual([
        { op: "remove", id: "mcp-a", expectedVersion: "9", expectedPublicKey: "A".repeat(43) },
        { op: "remove", id: "mcp-a", expectedVersion: "9" },
      ]);
    } finally {
      spy.mockRestore();
      restore();
    }
  });
});
