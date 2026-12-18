/**
 * memory-attribute-address.ts — the Memory record-id rule for a reference that
 * addresses a declared attribute (flair#3435). PURE: imports nothing, because
 * resources import this compiled helper statically (flair#1775).
 */

/** The named error for an id or reference that addresses a declared attribute. */
export const MEMORY_ATTRIBUTE_SUFFIX_ERROR = "memory_id_attribute_suffix";

/** Every DECLARED attribute of `type Memory`, as `memory-attributes.ts` lists
 *  them. A hand table: this module must load nothing, so it cannot import that
 *  contract; test/unit/memory-attribute-address.test.ts pins each name against
 *  the contract list, so an addition to `DECLARED_MEMORY_ATTRIBUTES` fails there
 *  until it is added here. Schema-only changes are checked by a separate test. */
const DECLARED: ReadonlySet<string> = new Set([
  "id",
  "agentId",
  "content",
  "contentHash",
  "trigger",
  "visibility",
  "embedding",
  "embeddingModel",
  "embeddedContentHash",
  "tags",
  "durability",
  "source",
  "type",
  "createdAt",
  "updatedAt",
  "instanceToken",
  "expiresAt",
  "retrievalCount",
  "lastRetrieved",
  "usageCount",
  "writeBackWriteId",
  "promotionStatus",
  "promotedAt",
  "promotedBy",
  "promotionContentHash",
  "archived",
  "archivedAt",
  "archivedBy",
  "parentId",
  "derivedFrom",
  "sessionId",
  "lastReflected",
  "supersedes",
  "subject",
  "summary",
  "validFrom",
  "validTo",
  "_safetyFlags",
  "provenance",
  "originatorInstanceId",
  "metadata",
  "entities",
  "skillSubjectId",
  "meta",
  "kind",
  "_originatorInstanceId",
  "_syncedFrom",
  "_syncedAt",
]);

/** The most single decodes the rule applies on top of the string as sent; the
 *  loop also checks the string as sent, so it inspects at most five strings. */
const MAX_DECODE_LAYERS = 4;

/** One decode layer, the same decode `memory-id-policy.ts` shares with the
 *  auth middleware: the raw segment when it is not valid percent-encoding.
 *  Exported so a test can pin parity with `decodeMemoryIdSegment`. */
export function decodeAddressSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The names in the hand table above, for the contract-parity test. */
export const DECLARED_ATTRIBUTE_NAMES: readonly string[] = Object.freeze([...DECLARED]);

/**
 * True when `value` is a string whose part after its FIRST `.` exactly
 * (case-sensitive) names a declared Memory attribute, at the string as sent or
 * at any of at most four single-decode layers. A malformed escape ends the
 * decode walk without throwing, so the layers checked before it still count.
 * Non-string values return false.
 */
export function addressesDeclaredMemoryAttribute(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let current = value;
  // Inspect the string as sent, then each single decode, up to MAX_DECODE_LAYERS.
  for (let layer = 0; layer <= MAX_DECODE_LAYERS; layer++) {
    const dot = current.indexOf(".");
    if (dot > -1 && DECLARED.has(current.slice(dot + 1))) return true;
    if (layer === MAX_DECODE_LAYERS) break;
    const decoded = decodeAddressSegment(current);
    if (decoded === current) return false;
    current = decoded;
  }
  return false;
}
