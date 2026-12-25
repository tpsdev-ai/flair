/**
 * restored-agent-2703.test.ts — flair#2703: what a real Harper does not show of
 * resources/restored-agent.ts. The rules themselves run there, in
 * test/integration/agent-restore-2703.test.ts.
 */
import { expect, test } from "bun:test";
import { archivedAgentProblem, restoredAgentRecord } from "../../resources/restored-agent.ts";
import { ServerRowValidatorMissingError } from "../../resources/server-row-validation.ts";

const agent = { id: "a", name: "a", publicKey: "pending", createdAt: "2025-05-01T08:00:00.000Z" };

test("a missing validator is an error, not a field that cannot be restored", () => {
  expect(() => archivedAgentProblem({ name: "Agent" }, "a", agent)).toThrow(ServerRowValidatorMissingError);
  const table = { name: "Agent", primaryKey: "id", attributes: [], prototype: { validate() {} } };
  expect(archivedAgentProblem(table, "a", agent)).toBeNull();
});

test("the record has no key for a field that the archive does not hold, which JSON would hide", () => {
  const now = "2025-06-01T08:00:00.000Z";
  expect(restoredAgentRecord(agent, null, now, "flair_local")).toStrictEqual({ ...agent, admin: false, originatorInstanceId: "flair_local", updatedAt: now });
});
