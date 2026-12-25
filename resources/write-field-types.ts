/**
 * The type check of a client write: a declared field takes null or a value of its declared type, as the
 * table's own validator decides, which Harper runs again at commit. Only an `Any` field takes an object;
 * Harper would also take one in a field with declared sub-properties, which no table has. Not checked: an
 * undeclared field, the primary key (it has rules of its own), and a `Blob`, which Asset.ts converts.
 */
import { holdsObject } from "./object-body-guard.js";
import { ServerRowValidatorMissingError } from "./server-row-validation.js";

/** The types that are checked, also as elements of a list. test/unit/write-field-types.test.ts looks for others in the schemas. */
export const CHECKED_FIELD_TYPES: Readonly<Record<string, string>> = Object.freeze({
  String: "string", ID: "string", Boolean: "boolean", Float: "number", Int: "32-bit whole number", Long: "whole number", BigInt: "whole number",
});

/** Throws a 400 that names the first field with a wrong type, never its value. `body` is a record or a list of records; a buffer or a stream passes. */
export function checkFieldTypes(table: any, body: unknown): void {
  if (typeof table.prototype?.validate !== "function") throw new ServerRowValidatorMissingError(table.name);
  for (const record of Array.isArray(body) ? body : [body]) {
    if (Object.prototype.toString.call(record) !== "[object Object]") continue;
    for (const [name, value] of Object.entries(record)) {
      const { type, elements } = table.attributes.find((field: any) => field.name === name) ?? {};
      const word = CHECKED_FIELD_TYPES[type === "array" ? elements?.type : type];
      if (value == null || !word || name === table.primaryKey) continue;
      try {
        if (holdsObject(value)) throw null;
        // The validator converts the elements of a list in place: it gets a copy.
        table.prototype.validate.call(table, { [name]: Array.isArray(value) ? [...value] : value }, true);
      } catch {
        const message = `${name} must be a ${type === "array" ? `list of ${word}s` : word}`;
        throw Object.assign(new Error(message), { statusCode: 400, code: "ValidationError", detail: [{ path: name, code: "type", message }] });
      }
    }
  }
}
