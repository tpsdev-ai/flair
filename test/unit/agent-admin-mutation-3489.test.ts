/**
 * flair#3489 slice 2a: the facts the new command resource depends on that a
 * pure test can pin without Harper.
 *
 * 1. R2: admission is safe only while the shipped config.yaml keeps
 *    `authentication.authorizeLocal: false`. The credential-evidence check is
 *    presence-only, and Harper forges a credential-less loopback request to
 *    super_user when authorizeLocal is true, so a header check would admit it.
 *    The file is parsed with js-yaml, as the real loader does.
 * 2. The journal confirmation predicate and outcome fence clearing. These
 *    exercise the marker functions only; they do not establish the HTTP
 *    `fence_cleared` response, which the real-Harper integration file covers.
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
import { journalMayHaveCommitted, soleAgentEntry } from "../../resources/write-journal-confirmation.js";

const CONFIG = readFileSync(join(import.meta.dir, "..", "..", "config.yaml"), "utf8");

/** Parse YAML and read `authentication.authorizeLocal` as the real parser does. */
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

  test("an applied entry means the commit may have run", () => {
    expect(journalMayHaveCommitted([entry()])).toBe(true);
    expect(journalMayHaveCommitted([entry({ applied: false })])).toBe(false);
    expect(journalMayHaveCommitted([])).toBe(false);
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

describe("the public command's admission (m5)", () => {
  test("only the admin verdict admits", () => {
    expect(adminCommandAdmission("admin")).toEqual({ kind: "admit" });
  });

  test("a verified non-administrator and a trusted internal call are 403", () => {
    expect(adminCommandAdmission("non-admin", "agent")).toEqual({ kind: "refuse", status: 403, code: "forbidden" });
    expect(adminCommandAdmission("internal", "internal")).toEqual({ kind: "refuse", status: 403, code: "forbidden" });
  });

  test("an anonymous or undefined verdict is 401", () => {
    expect(adminCommandAdmission("deny", "anonymous")).toEqual({ kind: "refuse", status: 401, code: "authentication required" });
    expect(adminCommandAdmission("deny")).toEqual({ kind: "refuse", status: 401, code: "authentication required" });
  });
});
