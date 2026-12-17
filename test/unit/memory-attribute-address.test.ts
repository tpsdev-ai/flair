/**
 * memory-attribute-address.test.ts — flair#3435 item 1.
 *
 * The pure predicate: a Memory id or reference is ambiguous when the part
 * after its FIRST `.` exactly (case-sensitive) names a declared Memory
 * attribute, at the string as sent or at any decode layer (bounded at four).
 */
import { describe, expect, test } from "bun:test";
import { addressesDeclaredMemoryAttribute } from "../../src/lib/memory-attribute-address.js";
import { DECLARED_MEMORY_ATTRIBUTES } from "../../src/lib/memory-attributes.js";
import { SKIP_REASON_CLASS } from "../../resources/federation-classify.js";

describe("addressesDeclaredMemoryAttribute — every declared attribute is ambiguous", () => {
  for (const attribute of DECLARED_MEMORY_ATTRIBUTES) {
    test(`x.${attribute} is ambiguous`, () => {
      expect(addressesDeclaredMemoryAttribute(`x.${attribute}`)).toBe(true);
    });
  }

  test("the five newest fields are ambiguous", () => {
    for (const field of ["meta", "kind", "_originatorInstanceId", "_syncedFrom", "_syncedAt"]) {
      expect(DECLARED_MEMORY_ATTRIBUTES).toContain(field as never);
      expect(addressesDeclaredMemoryAttribute(`x.${field}`)).toBe(true);
    }
  });
});

describe("addressesDeclaredMemoryAttribute — split at the first dot, exact and case-sensitive", () => {
  test("only the part after the FIRST dot is matched", () => {
    expect(addressesDeclaredMemoryAttribute("a.b.meta")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("a.content.b")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("a.content")).toBe(true);
  });

  test("the name is case-sensitive", () => {
    expect(addressesDeclaredMemoryAttribute("x.Meta")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("x.META")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("x.meta")).toBe(true);
  });

  test("an undeclared or absent remainder is allowed", () => {
    expect(addressesDeclaredMemoryAttribute("x.unknown")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("x")).toBe(false);
    expect(addressesDeclaredMemoryAttribute("x%2Fmeta")).toBe(false);
  });

  test("a non-string is not an id", () => {
    for (const value of [undefined, null, 42, {}, ["x.meta"]]) {
      expect(addressesDeclaredMemoryAttribute(value)).toBe(false);
    }
  });
});

describe("addressesDeclaredMemoryAttribute — every decode layer counts, bounded at four", () => {
  test("an encoded dot that decodes onto a declared attribute is ambiguous", () => {
    expect(addressesDeclaredMemoryAttribute("x%2Emeta")).toBe(true);
    expect(addressesDeclaredMemoryAttribute("x%2emeta")).toBe(true);
    expect(addressesDeclaredMemoryAttribute("x%252Emeta")).toBe(true);
    expect(addressesDeclaredMemoryAttribute("x%25252Emeta")).toBe(true);
  });

  test("a malformed escape stops the walk without throwing and the as-sent layer still counts", () => {
    expect(addressesDeclaredMemoryAttribute("x%ZZ.meta")).toBe(true);
    expect(addressesDeclaredMemoryAttribute("x%ZZ.unknown")).toBe(false);
  });

  test("the bound stops the walk at four decodes", () => {
    // Four decodes leave `x%2Emeta`, whose remainder is not declared.
    expect(addressesDeclaredMemoryAttribute("x%252525252Emeta")).toBe(false);
  });

  test("the federation skip reason is non-retryable", () => {
    expect(SKIP_REASON_CLASS.memory_attribute_suffix_not_federated).toBe("non_retryable");
  });
});
