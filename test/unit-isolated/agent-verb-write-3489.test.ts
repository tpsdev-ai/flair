/**
 * agent-verb-write-3489.test.ts — the two answers of resources/agent-verb-write.ts
 * that a real Harper does not produce on demand: an operation that settles
 * without storing anything, and a commit that fails. The other answers are
 * pinned against a real Harper in test/integration/agent-verb-lock-3489.test.ts.
 */
import { expect, mock, test } from "bun:test";
import { agentVerbDouble } from "../helpers/agent-verb-double";

mock.module("harper", () => ({ databases: { flair: {} }, server: {}, Resource: class {} }));

const { writeAgentVerb } = await import("../../resources/agent-verb-write.ts");
const { agentWriteOutcomeUnknown } = await import("../../resources/agent-write-lock.ts");

test("a write that settles without storing anything answers 500 agent_write_not_applied and leaves no fence", async () => {
  for (const stored of [false, true]) {
    const id = `not-applied-${stored}`;
    const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
    const double = agentVerbDouble(rows);
    (globalThis as any).transaction = double.transaction;
    const result = await writeAgentVerb(
      { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
      async () => {
        const operation = double.stage(id, { id, runtime: "after" });
        if (!stored) operation.commit = () => {};
        return { kind: "written" as const, value: "written" };
      },
    );
    if (stored) {
      expect(result).toEqual({ kind: "done", value: "written" });
    } else {
      expect(result.kind).toBe("refusal");
      const { response } = result as { response: Response };
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "agent_write_not_applied" });
    }
    expect(rows.get(id).runtime).toBe(stored ? "after" : "before");
    expect(agentWriteOutcomeUnknown(id)).toBe(false);
  }
});

test("a commit that fails answers 503 write_outcome_unknown and fences the id", async () => {
  const id = "commit-fails";
  const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
  const double = agentVerbDouble(rows);
  (globalThis as any).transaction = double.transaction;
  const result = await writeAgentVerb(
    { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
    async () => {
      double.stage(id, { id, runtime: "after" }).commit = () => { throw new Error("commit failed"); };
      return { kind: "written" as const, value: "written" };
    },
  );
  expect(result.kind).toBe("refusal");
  const { response } = result as { response: Response };
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "write_outcome_unknown" });
  expect(agentWriteOutcomeUnknown(id)).toBe(true);
});
