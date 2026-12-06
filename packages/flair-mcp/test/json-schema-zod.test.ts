import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { jsonSchemaToZodShape } from "../src/json-schema-zod.ts";

describe("jsonSchemaToZodShape", () => {
  test("required string + optional coerced number", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        query: { type: "string", description: "q" },
        limit: { type: "number", description: "n" },
      },
      required: ["query"],
    });
    expect(shape.query.parse("hi")).toBe("hi");
    expect(shape.limit.parse("5")).toBe(5);
    expect(shape.limit.parse(undefined)).toBeUndefined();
  });

  test("enum + string array", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        type: { type: "string", enum: ["session", "fact"] },
        tags: { type: "array", items: { type: "string" } },
      },
    });
    expect(shape.type.parse("session")).toBe("session");
    expect(shape.tags.parse(["a", "b"])).toEqual(["a", "b"]);
  });

  test("a string's minLength and maxLength bound its length in Unicode code points", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { key: { type: "string", minLength: 1, maxLength: 3 } },
      required: ["key"],
    });
    expect(shape.key.parse("a")).toBe("a");
    expect(shape.key.parse("abc")).toBe("abc");
    expect(shape.key.parse("\u{1F600}".repeat(3))).toBe("\u{1F600}".repeat(3));
    const issues = (value: string) => shape.key.safeParse(value).error?.issues.map((i: any) => i.message);
    expect(issues("")).toEqual(["length must be at least 1 Unicode code point"]);
    expect(issues("abcd")).toEqual(["length must be at most 3 Unicode code points"]);
    expect(issues("\u{1F600}".repeat(4))).toEqual(["length must be at most 3 Unicode code points"]);
  });

  test("a string's minLength and maxLength stay in the generated JSON Schema", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { key: { type: "string", minLength: 1, maxLength: 3, description: "Entry key" } },
      required: ["key"],
    });
    expect(toJsonSchemaCompat(z.object(shape), { strictUnions: true, pipeStrategy: "input" }).properties.key)
      .toEqual({ type: "string", minLength: 1, maxLength: 3, description: "Entry key" });
  });
});
