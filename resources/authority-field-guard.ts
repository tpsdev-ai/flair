import { MEMORY_AUTHORITY_FIELDS, MEMORY_CANDIDATE_AUTHORITY_FIELDS, authorityFieldRefusalBody } from "../packages/flair-client/src/authority-fields.js";
import { PROMOTION_BINDING_FIELDS, applyPromotionBinding } from "./promotion-binding.js";

/** Workflow verdicts can only be stamped by their trusted raw-table paths.
 * Keep unchanged echoes compatible with full-row clients, and preserve omitted
 * stamps on PUT; omission must not erase a verdict. A Memory content change
 * drops Memory's stamps; other tables keep theirs. No admin/body bypass. */
export const AUTHORITY_FIELDS = {
  Memory: MEMORY_AUTHORITY_FIELDS,
  MemoryCandidate: MEMORY_CANDIDATE_AUTHORITY_FIELDS,
} as const;

export async function guardAuthorityFields(
  getExisting: () => unknown,
  content: any,
  table: keyof typeof AUTHORITY_FIELDS,
): Promise<Response | null> {
  const existing = await getExisting() as Record<string, unknown> | undefined;
  // flair#3584: a Memory write whose four approval fields are exactly what a read
  // of the stored row shows counts as not sending them. A read shows an approval
  // that does not match the stored text as nulls; the stored values decide below.
  if (table === "Memory") {
    const shown = applyPromotionBinding(existing);
    if (PROMOTION_BINDING_FIELDS.every((field) => content[field] === shown?.[field])) {
      for (const field of PROMOTION_BINDING_FIELDS) delete content[field];
    }
  }
  for (const field of AUTHORITY_FIELDS[table]) {
    if (Object.hasOwn(content, field) && content[field] !== existing?.[field]) {
      return new Response(authorityFieldRefusalBody(field), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }
  }
  // Memory's verdict and content binding attest to its content, so a Memory
  // content change drops them. Null the columns (do not merely delete) so PATCH
  // and PUT both drop them. Other tables' fields are preserved below.
  if (table === "Memory" && existing && Object.hasOwn(content, "content") && content.content !== existing.content) {
    for (const field of AUTHORITY_FIELDS[table]) content[field] = null;
    return null;
  }
  for (const field of AUTHORITY_FIELDS[table]) {
    if (existing && Object.hasOwn(existing, field)) content[field] = existing[field];
  }
  return null;
}

export function stripAuthorityFields(
  record: Record<string, unknown>,
  table: keyof typeof AUTHORITY_FIELDS,
): void {
  for (const field of AUTHORITY_FIELDS[table]) delete record[field];
}
