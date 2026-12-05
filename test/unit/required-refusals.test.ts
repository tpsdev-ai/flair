// Unit checks for the pinned refusal-only list (test/helpers/required-refusals.ts).
import { describe, expect, test } from "bun:test";
import { REQUIRED_REFUSALS, requiredRefusalCounts, requiredRefusalProblems, type RequiredRefusal } from "../helpers/required-refusals";

describe("required refusal-only list", () => {
  test("the list is exactly the pinned identities", () => {
    expect(REQUIRED_REFUSALS.map((r) => r.id)).toEqual([
      "native-tool:soul_set native-text",
      "native-tool:soul_set native-structured",
      "stdio-tool:soul_set stdio-text",
      "rest-verb:InstructionVersion post",
      "rest-verb:InstructionVersion put",
      "rest-verb:InstructionVersion patch",
      "rest-verb:InstructionVersion delete",
      "rest-verb:MemoryHostSource post",
      "rest-verb:MemoryHostSource put",
      "rest-verb:MemoryHostSource patch",
      "rest-verb:MemoryHostSource delete",
      "table-publish:AgentKeyRegistration",
      "table-publish:InstructionVersion",
      "oauth-root",
    ]);
  });
  test("every entry is witnessed or assigned, exactly once", () => {
    expect(requiredRefusalProblems()).toEqual([]);
    expect(requiredRefusalCounts()).toEqual({ witnessed: 14 });
  });
  test("an entry without a disposition, or with both, is named", () => {
    const copy = (): RequiredRefusal[] => REQUIRED_REFUSALS.map((r) => ({ ...r }));
    const none = copy();
    delete none[13].witnessed;
    expect(requiredRefusalProblems(none)).toEqual(["required refusal oauth-root has no disposition (neither witnessed nor assigned)"]);
    const both = copy();
    both[3] = { ...both[3], assigned: { to: "rest-baseline", reason: "r" } };
    expect(requiredRefusalProblems(both)).toEqual(["required refusal rest-verb:InstructionVersion post is both witnessed and assigned"]);
    const unknown = copy();
    unknown[11] = { ...unknown[11], assigned: { to: "later" as any, reason: "r" } };
    delete unknown[11].witnessed;
    expect(requiredRefusalProblems(unknown)).toEqual(["required refusal table-publish:AgentKeyRegistration is assigned without a known check and a reason"]);
    const noCase = copy();
    noCase[4] = { ...noCase[4], witnessed: { manifest: "registration", entry: "InstructionVersion", form: "put" } };
    expect(requiredRefusalProblems(noCase)).toEqual(["required refusal rest-verb:InstructionVersion put is witnessed by the registration manifest without a case"]);
    const otherVerb = copy();
    otherVerb[4] = { ...otherVerb[4], witnessed: { ...otherVerb[3].witnessed! } };
    expect(otherVerb[4].id).toBe("rest-verb:InstructionVersion put");
    expect(requiredRefusalProblems(otherVerb)).toEqual([
      "required refusal rest-verb:InstructionVersion put is witnessed by InstructionVersion post case InstructionVersion:post:refused, not by its own table and verb",
    ]);
    const twice = copy();
    twice.push({ ...twice[0] });
    expect(requiredRefusalProblems(twice)).toEqual(["required refusal native-tool:soul_set native-text is listed twice"]);
  });
});
