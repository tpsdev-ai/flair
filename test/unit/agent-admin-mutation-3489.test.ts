/**
 * flair#3489 slice 2a: the two facts the new command resource depends on that a
 * pure test can pin without Harper.
 *
 * 1. R2: admission is safe only while the shipped config.yaml keeps
 *    `authentication.authorizeLocal: false` (the credential-evidence check is
 *    presence-only, and Harper forges a credential-less loopback request to
 *    super_user when authorizeLocal is true).
 * 2. R4: the outcome fence has a production clear path, and clearing is
 *    idempotent (recheck on an id with no fence succeeds and reports false).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentWriteOutcomeUnknown,
  clearAgentWriteOutcomeFence,
  markAgentWriteOutcomeUnknown,
  resetAgentWriteOutcomeUnknownForTest,
} from "../../resources/agent-write-lock.js";
import { adminCommandAdmission } from "../../src/lib/agent-admin-admission.js";
import { confirmingWriteEntry } from "../../resources/write-journal-confirmation.js";

const CONFIG = readFileSync(join(import.meta.dir, "..", "..", "config.yaml"), "utf8");

/** The value of a top-level-under-`authentication` key, or null when unset. */
function authenticationValue(key: string): string | null {
  const line = CONFIG.split("\n").find((text) => text.startsWith(`  ${key}:`) && !text.startsWith("   "));
  if (line === undefined) return null;
  const value = line.slice(line.indexOf(":") + 1).trim();
  return value === "" ? null : value;
}

describe("AgentAdminMutation admission (R2)", () => {
  test("the shipped config.yaml sets authentication.authorizeLocal to false", () => {
    expect(authenticationValue("authorizeLocal")).toBe("false");
  });
});

describe("the journal confirmation (m1)", () => {
  const store = { name: "agent-store" };
  const entry = (over: Record<string, unknown> = {}) => ({ operation: { store, key: "agent-a" }, applied: true, ...over });

  test("one applied write for this store and id confirms it", () => {
    expect(confirmingWriteEntry([entry()], store, "agent-a")).not.toBeNull();
  });

  test("a write whose commit did not apply is not confirmed", () => {
    expect(confirmingWriteEntry([entry({ applied: false })], store, "agent-a")).toBeNull();
  });

  test("a skipped or superseded journal entry is not confirmed", () => {
    expect(confirmingWriteEntry([entry({ operation: { store, key: "agent-a", skipped: true } })], store, "agent-a")).toBeNull();
    expect(confirmingWriteEntry([entry({ operation: { store, key: "agent-a", superseded: true } })], store, "agent-a")).toBeNull();
  });

  test("an absent entry, another store or another id does not confirm this one", () => {
    expect(confirmingWriteEntry([], store, "agent-a")).toBeNull();
    expect(confirmingWriteEntry([entry()], { name: "other" }, "agent-a")).toBeNull();
    expect(confirmingWriteEntry([entry()], store, "agent-b")).toBeNull();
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
