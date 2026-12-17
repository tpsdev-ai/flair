/**
 * memory-attribute-address.ts — the Memory record-id rule for a reference that
 * addresses a declared attribute (flair#3435). PURE: data-only imports.
 *
 * Harper splits a by-id path at the FIRST dot and binds the base id when the
 * remainder exactly names a declared attribute of the table, so `/Memory/x.meta`
 * acts on row `x` rather than on a row whose id is `x.meta`. A Memory id or a
 * `supersedes` reference that carries such a suffix therefore addresses the
 * base row, which no stored Memory id means. The same ambiguity can hide one
 * decode layer down (`x%2Emeta`), so the rule checks the string as sent and
 * every single decode while decoding still changes it, bounded at four layers.
 */

import { DECLARED_MEMORY_ATTRIBUTES } from "./memory-attributes.js";
import { decodeMemoryIdSegment } from "./memory-id-policy.js";

const DECLARED = new Set<string>(DECLARED_MEMORY_ATTRIBUTES as readonly string[]);

/** The named error for an id or reference that addresses a declared attribute. */
export const MEMORY_ATTRIBUTE_SUFFIX_ERROR = "memory_id_attribute_suffix";

/** The most decode layers the rule inspects, including the string as sent. */
const MAX_DECODE_LAYERS = 4;

/**
 * True when `value` is a string whose part after its FIRST `.` exactly
 * (case-sensitive) names a declared Memory attribute, at the string as sent or
 * at any of at most four single-decode layers. A malformed escape ends the
 * decode walk without throwing, so the layers checked before it still count.
 * A non-string is not a Memory id and returns false.
 */
export function addressesDeclaredMemoryAttribute(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let current = value;
  for (let layer = 0; layer <= MAX_DECODE_LAYERS; layer++) {
    const dot = current.indexOf(".");
    if (dot > -1 && DECLARED.has(current.slice(dot + 1))) return true;
    const decoded = decodeMemoryIdSegment(current);
    if (decoded === current) return false;
    current = decoded;
  }
  return false;
}
