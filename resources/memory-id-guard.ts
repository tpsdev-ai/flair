/**
 * memory-id-guard.ts — the resource-layer refusal for a Memory id that ends in
 * the `.content` property suffix (flair#2199).
 *
 */
import { MEMORY_CONTENT_SELECTOR_SUFFIX, endsWithContentSelectorSuffix, decodeMemoryIdSegment } from "../src/lib/memory-id-policy.js";
import { addressesDeclaredMemoryAttribute, MEMORY_ATTRIBUTE_SUFFIX_ERROR } from "../src/lib/memory-attribute-address.js";

/** The named error for an id or `supersedes` reference that addresses a
 *  declared Memory attribute (flair#3435). */
export { MEMORY_ATTRIBUTE_SUFFIX_ERROR };

/** The named error for a Memory write naming an id that ends in `.content`. */
export const CONTENT_SUFFIX_ID_ERROR = "memory_id_content_suffix";

/** The named 400 for one offending id. */
export function contentSuffixIdDenial(id: string): Response {
  return new Response(
    JSON.stringify({
      error: CONTENT_SUFFIX_ID_ERROR,
      message: `Memory ids must not end in "${MEMORY_CONTENT_SELECTOR_SUFFIX}".`,
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/**
 * Refuse a write when any of its named ids (the URL-bound id and/or a body id)
 * ends in the `.content` suffix.
 */
export function refuseContentSuffixId(ids: unknown[], target?: { pathname?: unknown }): Response | null {
  const rawId = typeof target?.pathname === "string"
    ? decodeMemoryIdSegment(target.pathname.split("/").at(-1) ?? "")
    : undefined;
  const bad = [...ids, rawId].find((id) => endsWithContentSelectorSuffix(id));
  return bad === undefined ? null : contentSuffixIdDenial(String(bad));
}

/**
 * The named 400 for one id or reference that addresses a declared Memory
 * attribute. The message names the offending field and never the value.
 */
export function memoryAttributeSuffixDenial(field: "id" | "supersedes"): Response {
  return new Response(
    JSON.stringify({
      error: MEMORY_ATTRIBUTE_SUFFIX_ERROR,
      message: `Memory ${field} must not address a declared Memory attribute.`,
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/**
 * Refuse a write when any of its named ids (the URL-bound id and/or a body id)
 * addresses a declared Memory attribute. The `.content` reservation answers
 * first, with its own code, so this runs after refuseContentSuffixId.
 */
export function refuseMemoryAttributeAddress(ids: unknown[], target?: { pathname?: unknown }): Response | null {
  const rawId = typeof target?.pathname === "string"
    ? decodeMemoryIdSegment(target.pathname.split("/").at(-1) ?? "")
    : undefined;
  const offending = [...ids, rawId].find((id) => addressesDeclaredMemoryAttribute(id));
  return offending === undefined ? null : memoryAttributeSuffixDenial("id");
}

/**
 * Refuse a write when any record's `supersedes` reference addresses a declared
 * Memory attribute. Same predicate as put()'s per-record refusal.
 */
export function refuseSupersedesAttributeAddress(records: readonly unknown[]): Response | null {
  const offending = records.find((record) =>
    record !== null && typeof record === "object"
      && addressesDeclaredMemoryAttribute((record as { supersedes?: unknown }).supersedes));
  return offending === undefined ? null : memoryAttributeSuffixDenial("supersedes");
}

/**
 * The record id a Memory reference resolves to, the way Harper resolves a
 * by-id path: decode it once. A reference whose remainder after the FIRST dot
 * exactly names a declared attribute — at the string as sent or any of up to
 * four single decodes — would address the base row over REST, so it is treated
 * as ambiguous and resolves to undefined
 * (the caller refuses with `memory_id_attribute_suffix`). A reference that
 * carries no such suffix resolves to its once-decoded form; a non-string
 * resolves to undefined. Memory.ts resolves a `supersedes` reference with this
 * once, before lock planning and the predecessor read, and uses the result for
 * the reserved-id check, the authorization read (non-admin agents only), the
 * stored reference and the close (flair#2307, flair#3435).
 */
export function resolveMemoryReferenceId(ref: unknown): string | undefined {
  if (typeof ref !== "string") return undefined;
  if (addressesDeclaredMemoryAttribute(ref)) return undefined;
  return decodeMemoryIdSegment(ref);
}

/** The named error for a `supersedes` target whose read failed (flair#2307). */
export const SUPERSEDES_TARGET_UNREADABLE_ERROR = "supersedes_target_unreadable";
/** The named error for a `supersedes` target that does not exist (flair#2307). */
export const SUPERSEDES_TARGET_MISSING_ERROR = "supersedes_target_missing";

/**
 * Refuse a write whose `supersedes` target could not be read: the predecessor
 * read every write with a `supersedes` makes (prepareSkillBody in
 * resources/skill-version-write.ts), or, for a non-admin agent, the
 * authorization read. A client error from the read (an id Harper cannot look
 * up) answers 400; anything else 503, since a retry can succeed. Nothing has
 * been written when this is returned.
 */
export function supersedesTargetUnreadable(err: unknown): Response {
  const code = (err as { statusCode?: unknown } | null | undefined)?.statusCode;
  const status = typeof code === "number" && code >= 400 && code < 500 ? 400 : 503;
  return new Response(
    JSON.stringify({
      error: SUPERSEDES_TARGET_UNREADABLE_ERROR,
      message: "the record named by `supersedes` could not be read; nothing was written",
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** Refuse a write whose `supersedes` names a record that does not exist. */
export function supersedesTargetMissing(): Response {
  return new Response(
    JSON.stringify({
      error: SUPERSEDES_TARGET_MISSING_ERROR,
      message: "the record named by `supersedes` does not exist; nothing was written",
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}
