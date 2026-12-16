import { describe, expect, test } from "bun:test";
import { stampCreateVisibility } from "../../resources/memory-visibility.js";

describe("stampCreateVisibility", () => {
  test("keeps an explicit private value", () => {
    const record: Record<string, any> = { durability: "persistent", visibility: "private" };
    expect(stampCreateVisibility(record)).toBe("private");
    expect(record.visibility).toBe("private");
  });

  test("keeps an explicit shared value", () => {
    const record: Record<string, any> = { durability: "standard", visibility: "shared" };
    expect(stampCreateVisibility(record)).toBe("shared");
    expect(record.visibility).toBe("shared");
  });

  test("carries a valid stored value when the record omits visibility", () => {
    const record: Record<string, any> = { durability: "standard" };
    expect(stampCreateVisibility(record, { visibility: "shared" })).toBe("shared");
    expect(record.visibility).toBe("shared");
  });

  test("treats null on the record as omitted and carries the stored value", () => {
    const record: Record<string, any> = { durability: "standard", visibility: null };
    expect(stampCreateVisibility(record, { visibility: "private" })).toBe("private");
    expect(record.visibility).toBe("private");
  });

  test("ignores an unrecognised stored value and applies the durability default", () => {
    const record: Record<string, any> = { durability: "standard" };
    expect(stampCreateVisibility(record, { visibility: "office" })).toBe("private");
    expect(record.visibility).toBe("private");
  });

  test("treats an unrecognised record value as omitted and uses the prior row", () => {
    const record: Record<string, any> = { durability: "standard", visibility: "office" };
    expect(stampCreateVisibility(record, { visibility: "shared" })).toBe("shared");
    expect(record.visibility).toBe("shared");
  });

  test("applies the durability default when there is no prior row", () => {
    const record: Record<string, any> = { durability: "persistent" };
    expect(stampCreateVisibility(record, null)).toBe("shared");
    expect(record.visibility).toBe("shared");
  });

  test("standard and absent durability default to private", () => {
    for (const durability of ["standard", undefined]) {
      const record: Record<string, any> = { durability };
      expect(stampCreateVisibility(record, null)).toBe("private");
      expect(record.visibility).toBe("private");
    }
  });

  test("ephemeral durability defaults to private", () => {
    const record: Record<string, any> = { durability: "ephemeral" };
    expect(stampCreateVisibility(record, null)).toBe("private");
    expect(record.visibility).toBe("private");
  });

  test("permanent durability defaults to shared", () => {
    const record: Record<string, any> = { durability: "permanent" };
    expect(stampCreateVisibility(record, null)).toBe("shared");
    expect(record.visibility).toBe("shared");
  });
});
