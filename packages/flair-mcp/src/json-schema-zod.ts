/**
 * JSON Schema → Zod raw shape for MCP SDK `server.tool()` (flair#1580).
 *
 * Lives in the adapter, not the descriptor module: Zod is an SDK concern.
 * Number/boolean use `z.coerce` so MCP clients that send stringified scalars
 * keep working (the previous hand-wired Zod schemas did the same).
 */

import { z, type ZodTypeAny } from "zod";
import { stringLengthProblem, type JsonSchemaObject, type JsonSchemaProperty } from "./tool-descriptors/index.js";

export function jsonSchemaToZodShape(schema: JsonSchemaObject): Record<string, ZodTypeAny> {
  const required = new Set(schema.required ?? []);
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    let t = propToZod(prop);
    if (prop.description) t = t.describe(prop.description);
    if (!required.has(key)) t = t.optional();
    if (prop.default !== undefined) t = t.default(prop.default);
    shape[key] = t;
  }
  return shape;
}

function propToZod(prop: JsonSchemaProperty): ZodTypeAny {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const [first, ...rest] = prop.enum;
    return z.enum([first, ...rest] as [string, ...string[]]);
  }
  switch (prop.type) {
    case "string": {
      // A declared minLength or maxLength is checked with the descriptors'
      // stringLengthProblem(), as native /mcp checks it, not with Zod's own
      // length checks; meta() keeps the bounds in the generated JSON Schema.
      const bounds: { minLength?: number; maxLength?: number } = {};
      if (typeof prop.minLength === "number") bounds.minLength = prop.minLength;
      if (typeof prop.maxLength === "number") bounds.maxLength = prop.maxLength;
      if (Object.keys(bounds).length === 0) return z.string();
      return z.string().superRefine((value, ctx) => {
        const problem = stringLengthProblem(value, prop);
        if (problem) ctx.addIssue({ code: "custom", message: problem });
      }).meta(bounds);
    }
    case "number":
      return z.coerce.number();
    case "boolean":
      return z.coerce.boolean();
    case "array":
      if (prop.items?.type === "string") return z.array(z.string());
      throw new Error(`unsupported array items: ${JSON.stringify(prop.items)}`);
    default:
      throw new Error(`unsupported json schema type: ${JSON.stringify(prop.type)}`);
  }
}
