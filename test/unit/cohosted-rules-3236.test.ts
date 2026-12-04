/**
 * cohosted-rules-3236.test.ts — the identity and deactivation rules Flair exports
 * for a co-hosted component (flair#3236).
 *
 * The package root must re-export the same predicate implementations Flair's
 * auth path uses, so both apply the same rule. These are functions of the row
 * they are given, though `agentIsAdmin` also decides a configured id with no
 * row; a role-based admin decision and `active` need the current row. The
 * per-value cases pin the rules those functions apply.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { agentIsAdmin, isPrincipalDeactivated } from "../../resources/in-process-api.ts";
import { agentIsAdmin as authorityAgentIsAdmin } from "../../resources/agent-admin.ts";
import { isPrincipalDeactivated as authorityIsPrincipalDeactivated } from "../../src/lib/principal-status.ts";

const savedAdminAgents = process.env.FLAIR_ADMIN_AGENTS;

beforeEach(() => {
  delete (process.env as any).FLAIR_ADMIN_AGENTS;
});

afterEach(() => {
  if (savedAdminAgents === undefined) delete (process.env as any).FLAIR_ADMIN_AGENTS;
  else process.env.FLAIR_ADMIN_AGENTS = savedAdminAgents;
});

describe("flair#3236 — exported predicates are the shared implementations", () => {
  it("agentIsAdmin is resources/agent-admin.ts's function object (re-exported by agent-auth)", () => {
    expect(agentIsAdmin).toBe(authorityAgentIsAdmin);
  });

  it("isPrincipalDeactivated is src/lib/principal-status.ts's function object", () => {
    expect(isPrincipalDeactivated).toBe(authorityIsPrincipalDeactivated);
  });
});

describe("flair#3236 — agentIsAdmin", () => {
  it("admits a row whose role is admin", () => {
    expect(agentIsAdmin("agent-a", { role: "admin" })).toBe(true);
  });

  it("does not admit a row that only mirrors admin: true", () => {
    expect(agentIsAdmin("agent-a", { role: "researcher", admin: true })).toBe(false);
  });

  it("admits a configured id with no row", () => {
    process.env.FLAIR_ADMIN_AGENTS = "agent-a, agent-b";
    expect(agentIsAdmin("agent-a", null)).toBe(true);
    expect(agentIsAdmin("agent-c", null)).toBe(false);
  });
});

describe("flair#3236 — isPrincipalDeactivated", () => {
  const cases: Array<[unknown, boolean, string]> = [
    [{ status: "active" }, false, "active"],
    [{ status: "deactivated" }, true, "deactivated"],
    [{ status: "suspended" }, true, "another non-active status"],
    [{ status: null }, true, "an explicit null status"],
    [{ status: "Active" }, true, "a case variant"],
    [{}, false, "an absent status is active (#2378)"],
    [null, false, "an absent principal"],
    [undefined, false, "an undefined principal"],
  ];

  for (const [principal, expected, label] of cases) {
    it(`${label} → ${expected ? "deactivated" : "not deactivated"}`, () => {
      expect(isPrincipalDeactivated(principal as any)).toBe(expected);
    });
  }
});
