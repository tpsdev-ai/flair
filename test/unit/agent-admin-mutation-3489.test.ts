/**
 * flair#3489 slice 2a: the facts the new command resource depends on that a
 * pure test can pin without Harper.
 *
 * 1. R2: the shipped config.yaml must set `authentication.authorizeLocal: false`.
 *    This test reads that value with js-yaml. The handler's own credential-header
 *    check runs independently of the setting.
 * 2. The journal confirmation predicate, the admission predicate and the
 *    outcome-fence markers. These exercise those functions only; the real-Harper
 *    integration file establishes the HTTP `fence_cleared: true` answer and the
 *    fenced refusals.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  agentWriteOutcomeUnknown,
  clearAgentWriteOutcomeFence,
  markAgentWriteOutcomeUnknown,
  resetAgentWriteOutcomeUnknownForTest,
} from "../../resources/agent-write-lock.js";
import { adminCommandAdmission } from "../../src/lib/agent-admin-admission.js";
import { verifyAgentAdminMutationBody } from "../../src/lib/agent-admin-mutation.js";
import { soleAgentEntry } from "../../resources/write-journal-confirmation.js";

const CONFIG = readFileSync(join(import.meta.dir, "..", "..", "config.yaml"), "utf8");

/** Parse YAML with js-yaml and read `authentication.authorizeLocal`. */
function authorizeLocalOf(text: string): unknown {
  const doc = yaml.load(text) as { authentication?: { authorizeLocal?: unknown } } | undefined;
  return doc?.authentication?.authorizeLocal;
}

describe("AgentAdminMutation admission (R2)", () => {
  test("the shipped config.yaml sets authentication.authorizeLocal to false", () => {
    expect(authorizeLocalOf(CONFIG)).toBe(false);
  });

  test("a decoy section with authorizeLocal above authentication is not read", () => {
    const decoy = ["decoy:", "  authorizeLocal: false", "authentication:", "  authorizeLocal: true", ""].join("\n");
    expect(authorizeLocalOf(decoy)).toBe(true);
  });
});

describe("the journal confirmation (m1)", () => {
  const store = { name: "agent-store" };
  const entry = (over: Record<string, unknown> = {}) => ({ operation: { store, key: "agent-a" }, applied: true, ...over });

  test("one applied write for this store and id confirms it", () => {
    expect(soleAgentEntry([entry()], store, "agent-a")).not.toBeNull();
  });

  test("a numeric journal key does not confirm a string id", () => {
    expect(soleAgentEntry([entry({ operation: { store, key: 42 } })], store, "42")).toBeNull();
  });

  test("a duplicate Agent entry, a skipped entry and a superseded entry do not confirm", () => {
    expect(soleAgentEntry([entry(), entry()], store, "agent-a")).toBeNull();
    expect(soleAgentEntry([entry({ operation: { store, key: "agent-a", skipped: true } })], store, "agent-a")).toBeNull();
    expect(soleAgentEntry([entry({ operation: { store, key: "agent-a", superseded: true } })], store, "agent-a")).toBeNull();
  });

  test("a write whose commit did not apply is not confirmed", () => {
    expect(soleAgentEntry([entry({ applied: false })], store, "agent-a")).toBeNull();
  });

  test("an absent entry, another store or another id does not confirm this one", () => {
    expect(soleAgentEntry([], store, "agent-a")).toBeNull();
    expect(soleAgentEntry([entry()], { name: "other" }, "agent-a")).toBeNull();
    expect(soleAgentEntry([entry()], store, "agent-b")).toBeNull();
  });
});

describe("the outcome fence's clear path (R4)", () => {
  test("mark sets it, clear removes it", () => {
    resetAgentWriteOutcomeUnknownForTest("agent-a");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(false);
    markAgentWriteOutcomeUnknown("agent-a");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(true);
    clearAgentWriteOutcomeFence("agent-a");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(false);
  });

  test("clearing an id with no fence is a no-op, and other ids are untouched", () => {
    resetAgentWriteOutcomeUnknownForTest("agent-a");
    resetAgentWriteOutcomeUnknownForTest("agent-b");
    markAgentWriteOutcomeUnknown("agent-b");
    clearAgentWriteOutcomeFence("agent-a");
    expect(agentWriteOutcomeUnknown("agent-a")).toBe(false);
    expect(agentWriteOutcomeUnknown("agent-b")).toBe(true);
    resetAgentWriteOutcomeUnknownForTest("agent-b");
  });
});

describe("the recheck response validator (B6)", () => {
  const command = { op: "recheck", id: "agent-a" } as const;

  test("a strict id, boolean verdict and no timestamp is accepted", () => {
    expect(verifyAgentAdminMutationBody({ op: "recheck", fence_cleared: false, stored: { id: "agent-a", status: "active" } }, command).ok).toBe(true);
  });

  test("a missing or nonboolean fence verdict is refused", () => {
    expect(verifyAgentAdminMutationBody({ op: "recheck", stored: { id: "agent-a" } }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ op: "recheck", fence_cleared: "no", stored: { id: "agent-a" } }, command).ok).toBe(false);
  });

  test("a contradictory error envelope, a wrong id and a wrong op are refused", () => {
    expect(verifyAgentAdminMutationBody({ op: "recheck", error: "failed", fence_cleared: true, stored: { id: "agent-a" } }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ op: "recheck", fence_cleared: true, stored: { id: "agent-b" } }, command).ok).toBe(false);
    expect(verifyAgentAdminMutationBody({ op: "status", fence_cleared: true, stored: { id: "agent-a" } }, command).ok).toBe(false);
  });
});

describe("the strict success envelope (B10)", () => {
  const stored = { id: "agent-a", status: "deactivated", defaultTrustTier: "endorsed", updatedAt: "2026-12-20T12:00:00.000Z" };
  const status = { op: "status", id: "agent-a", status: "deactivated" } as const;
  const promote = { op: "promote", id: "agent-a", defaultTrustTier: "endorsed" } as const;
  const recheck = { op: "recheck", id: "agent-a" } as const;

  for (const [label, command] of [["status", status], ["promote", promote], ["recheck", recheck]] as const) {
    test(`${label}: an own error property refuses, whatever its value`, () => {
      const body = { op: command.op, fence_cleared: false, update_hashes: ["agent-a"], skipped_hashes: [], stored };
      expect(verifyAgentAdminMutationBody({ ...body, error: null }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...body, error: { nested: true } }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...body, error: "" }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody(body, command).ok).toBe(true);
    });
  }

  for (const [label, command] of [["status", status], ["promote", promote]] as const) {
    test(`${label}: a malformed acknowledgement element refuses without throwing`, () => {
      const base = { op: command.op, skipped_hashes: [], stored };
      const throwing = { toString() { throw new Error("no string form"); } };
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: [throwing] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: [42] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: [{ id: "agent-a" }] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: ["agent-a", "agent-b"] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: "agent-a" }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: ["agent-a"], skipped_hashes: ["agent-b"] }, command).ok).toBe(false);
      expect(verifyAgentAdminMutationBody({ ...base, update_hashes: ["agent-a"], skipped_hashes: undefined }, command).ok).toBe(false);
    });
  }
});

describe("the public command's admission (m5)", () => {
  test("only the admin verdict admits", () => {
    expect(adminCommandAdmission("admin")).toEqual({ kind: "admit" });
  });

  test("a verified non-administrator and a trusted internal call are 403", () => {
    expect(adminCommandAdmission("non-admin", "agent")).toEqual({ kind: "refuse", status: 403, code: "forbidden" });
    expect(adminCommandAdmission("internal", "internal")).toEqual({ kind: "refuse", status: 403, code: "forbidden" });
  });

  test("an anonymous verdict, and a deny with no caller kind, are 401", () => {
    expect(adminCommandAdmission("deny", "anonymous")).toEqual({ kind: "refuse", status: 401, code: "authentication required" });
    expect(adminCommandAdmission("deny")).toEqual({ kind: "refuse", status: 401, code: "authentication required" });
  });
});
