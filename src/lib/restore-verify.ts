import { differingFields } from "./preserved-fields.js";
import { isPrincipalDeactivated } from "./principal-status.js";

export { RESTORE_PRESERVED_FIELDS } from "./preserved-fields.js";

/** An Agent row whose `status` says only whether the agent is deactivated. */
const statusByEffect = (row: unknown): unknown =>
  row && typeof row === "object" && !Array.isArray(row) ? { ...row, status: isPrincipalDeactivated(row) } : row;

/**
 * The archived Memory with the redacted text that the answer to its write reports, and without `contentHash`, `embedding`
 * and `embeddingModel` if `content` or `trigger` was replaced. Undefined if the answer reports no changed text.
 */
export function redactedMemory(archived: Record<string, unknown>, answer: any): Record<string, unknown> | undefined {
  if (!(answer?.redactedValues > 0)) return undefined;
  const changed = ["content", "summary", "trigger"].filter((field) =>
    typeof archived[field] === "string" && typeof answer.stored?.[field] === "string" && answer.stored[field] !== archived[field]);
  if (changed.length === 0) return undefined;
  const row = { ...archived, ...Object.fromEntries(changed.map((field) => [field, answer.stored[field]])) };
  if (changed.includes("content") || changed.includes("trigger")) for (const field of ["contentHash", "embedding", "embeddingModel"]) delete row[field];
  return row;
}

/** The names of the preserved fields that differ ({@link differingFields}). The `status` of an Agent is compared by its effect. */
export function comparePreservedFields(table: string, archived: unknown, restored: unknown): string[] {
  return table === "Agent"
    ? differingFields(table, statusByEffect(archived), statusByEffect(restored))
    : differingFields(table, archived, restored);
}
