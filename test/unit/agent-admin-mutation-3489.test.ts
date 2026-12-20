/**
 * flair#3489 slice 2a: the facts the new command resource depends on that a
 * pure test can pin without Harper.
 *
 * 1. R2: the presence-only credential check is safe only while the shipped
 *    config.yaml keeps `authentication.authorizeLocal: false`. The file is
 *    parsed here with js-yaml; Harper 5.4.6's component loader uses `yaml`, so
 *    this pins the shipped value, not the loader's parse.
 * 2. The journal confirmation predicate and outcome fence clearing. These
 *    exercise the marker functions only; the real-Harper integration file
 *    establishes the HTTP `fence_cleared` answer and the fenced refusals.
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
