/**
 * write-field-types.test.ts — the type check of a client write
 * (resources/write-field-types.ts) on its own, and the types that the schemas
 * declare. test/integration/write-field-types.test.ts runs it on a real Harper.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ServerRowValidatorMissingError } from "../../resources/server-row-validation";
import { CHECKED_FIELD_TYPES, checkFieldTypes } from "../../resources/write-field-types";

const SCHEMA_DIR = join(import.meta.dir, "..", "..", "schemas");

/** A table whose validator accepts "ok" and lists of it, records its calls and changes the list that it gets, as Harper's can. */
function table() {
  const calls: unknown[][] = [];
  class Note {
    static primaryKey = "id";
    static attributes = [
      { name: "id", type: "ID" }, { name: "text", type: "String" }, { name: "count", type: "Int" }, { name: "stamp", type: "BigInt" },
      { name: "tags", type: "array", elements: { type: "String" } }, { name: "vector", type: "array", elements: { type: "Float" } },
      { name: "meta", type: "Any" }, { name: "metas", type: "array", elements: { type: "Any" } }, { name: "data", type: "Blob" }, { name: "later", type: "Date" }, { name: "untyped" },
    ];
    validate(record: Record<string, unknown>, patch: boolean) {
      calls.push([structuredClone(record), patch]);
      const [value] = Object.values(record);
      if ([value].flat().some((item) => item !== "ok")) throw new SyntaxError(`Value ${String(value)} is wrong`);
      if (Array.isArray(value)) value.fill("changed");
    }
  }
  return { Note, calls };
}
function refusal(body: unknown, on: unknown = table().Note): any {
  try {
    checkFieldTypes(on, body);
  } catch (error) {
    return error;
  }
  return null;
}

describe("the declared types", () => {
  test("a schema uses only types that are checked, `Any` and `Blob`, and no field with declared sub-properties", () => {
    const used = new Set<string>();
    for (const file of readdirSync(SCHEMA_DIR)) {
      for (const [, body] of readFileSync(join(SCHEMA_DIR, file), "utf8").replace(/#.*|"""[\s\S]*?"""/g, "").matchAll(/\btype\s+\w+[^{]*\{([^}]*)\}/g)) {
        for (const [, type] of body.matchAll(/^\s*\w+\s*:\s*([^\s@]+)/gm)) used.add(type.replaceAll("!", "").replace(/^\[(\w+)\]$/, "$1"));
      }
    }
    // A type of its own (sub-properties), a list in a list or a type that is not checked would be one more here.
    expect([...used].sort()).toEqual([...Object.keys(CHECKED_FIELD_TYPES), "Any", "Blob"].sort());
  });
});

describe("checkFieldTypes", () => {
  test("a wrong value is refused with a 400 that names the field and its type, not the value", () => {
    for (const [field, value, message] of [
      ["text", "secret", "text must be a string"], ["count", "secret", "count must be a 32-bit whole number"], ["stamp", "secret", "stamp must be a whole number"],
      ["tags", ["ok", "secret"], "tags must be a list of strings"], ["vector", "secret", "vector must be a list of numbers"],
    ] as const) {
      const error = refusal({ id: 1, [field]: value });
      expect({ ...error }, field).toEqual({ statusCode: 400, code: "ValidationError", detail: [{ path: field, code: "type", message }] });
      expect(error.message).toBe(message);
      expect(error.cause).toBeUndefined();
    }
  });

  test("an object, an object in a list and a list in a list are refused without the validator", () => {
    const { Note, calls } = table();
    for (const value of [{ value: "ok" }, ["ok", { value: "ok" }], [["ok"]], new Date(), new Uint8Array(1)]) {
      expect(refusal({ text: value }, Note)?.detail[0].path).toBe("text");
      expect(refusal({ tags: value }, Note)?.detail[0].path).toBe("tags");
    }
    expect(calls).toEqual([]);
  });

  test("null, an undeclared field, the primary key, `Any`, `Blob` and a type that is not in the list are left alone", () => {
    const { Note, calls } = table();
    for (const value of [{ a: 1 }, 7, [{ a: 1 }]]) {
      expect(refusal({ id: value, meta: value, metas: value, data: value, later: value, untyped: value, other: value, constructor: value }, Note)).toBeNull();
    }
    expect(refusal({ text: null, tags: null, count: undefined }, Note)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("the validator gets one field at a time, as for a PATCH, and a copy of a list", () => {
    const { Note, calls } = table();
    const body = { text: "ok", tags: ["ok", "ok"] };
    expect(refusal(body, Note)).toBeNull();
    expect(calls).toEqual([[{ text: "ok" }, true], [{ tags: ["ok", "ok"] }, true]]);
    expect(body).toEqual({ text: "ok", tags: ["ok", "ok"] });
  });

  test("each record of a list is checked, also one that was parsed in another realm", () => {
    expect(refusal([{ text: "ok" }, { count: "wrong" }])?.detail[0].path).toBe("count");
    expect(refusal(runInNewContext(`({ text: 7 })`))?.detail[0].path).toBe("text");
    expect(refusal(runInNewContext(`[{ text: "ok" }, { text: 7 }]`))?.detail[0].path).toBe("text");
    expect(refusal(Object.assign(Object.create(null), { text: 7 }))?.detail[0].path).toBe("text");
  });

  test("a body that is not a record or a list of records is left to the handler", () => {
    for (const body of [undefined, null, "text", 7, true, [null, "text", [{ text: 7 }]], Object.assign(Buffer.from("text"), { text: 7 }), new Float32Array(2)]) expect(refusal(body)).toBeNull();
  });

  test("a table without a validator refuses the write", () => {
    expect(refusal({}, class Note {})).toBeInstanceOf(ServerRowValidatorMissingError);
    expect(refusal({ text: "ok" }, { name: "Note", attributes: [] })).toBeInstanceOf(ServerRowValidatorMissingError);
  });
});
