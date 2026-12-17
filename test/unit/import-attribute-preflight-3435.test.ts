/**
 * import-attribute-preflight-3435.test.ts — flair#3435 item 5.
 *
 * `flair import` preflights the export's Memory rows with the same predicate
 * before its first mutating request; this unit pins that admission decision.
 */
import { describe, expect, test } from "bun:test";
import { refusesImportedMemoryRow } from "../../src/commands/import.ts";

describe("flair import refuses an exported Memory row that addresses a declared attribute", () => {
  test("a bad late entry refuses the whole import", () => {
    expect(refusesImportedMemoryRow([
      { id: "m-1", supersedes: "m-0" },
      { id: "m-2" },
      { id: "m-3", supersedes: "m-2.meta" },
    ])).toBe(true);
    expect(refusesImportedMemoryRow([
      { id: "m-1" },
      { id: "m-2.meta" },
    ])).toBe(true);
    expect(refusesImportedMemoryRow([{ id: "m-1" }, { id: "m-2", supersedes: "m-1%252Emeta" }])).toBe(true);
  });

  test("plain and undeclared dotted rows pass (control)", () => {
    expect(refusesImportedMemoryRow([{ id: "m-1", supersedes: "m-0" }, { id: "m-2.legacy" }])).toBe(false);
    expect(refusesImportedMemoryRow([])).toBe(false);
  });
});
