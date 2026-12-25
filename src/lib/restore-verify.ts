import { differingFields } from "./preserved-fields.js";
import { isPrincipalDeactivated } from "./principal-status.js";

export { RESTORE_PRESERVED_FIELDS } from "./preserved-fields.js";

/** An Agent row whose `status` says only whether the agent is deactivated. */
const statusByEffect = (row: unknown): unknown =>
  row && typeof row === "object" && !Array.isArray(row) ? { ...row, status: isPrincipalDeactivated(row) } : row;

/** The names of the preserved fields that differ ({@link differingFields}). The `status` of an Agent is compared by its effect. */
export function comparePreservedFields(table: string, archived: unknown, restored: unknown): string[] {
  return table === "Agent"
    ? differingFields(table, statusByEffect(archived), statusByEffect(restored))
    : differingFields(table, archived, restored);
}
