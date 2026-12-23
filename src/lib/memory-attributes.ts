/** Shared Memory field contract for resource writers and federation readers.
 * Kept under src so the CLI build can include it within its rootDir; the
 * server build also emits this dependency under dist/src/lib.
 * Pure data: importing this contract never loads Harper.
 */

/** Every DECLARED attribute of `type Memory` in schemas/memory.graphql, in
 *  schema order. Keep in sync with the schema (the drift test enforces it). */
export const DECLARED_MEMORY_ATTRIBUTES = Object.freeze([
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
] as const);

/** Fields the codebase stores on a Memory row, named in the writer whitelist.
 *  Declared in `schemas/memory.graphql` (flair#3040) and still listed here
 *  because the federation projection wraps `meta`'s object value and the
 *  inbound/outbound whitelists name them explicitly:
 *    - `meta`   — the continuity-journal payload written by the capture path
 *                 (PUT /Memory/<id>, flair#1257 slice 3): {seq, processUUID,
 *                 sessionId, hook} and an optional `tool`; the PreCompact
 *                 hook's payload has `trigger` instead. Declared as `Any`.
 *    - `kind`   — carried on a couple of older rows.
 *    - `_originatorInstanceId`, `_syncedFrom`, `_syncedAt` — federation
 *                 bookkeeping stamped by the RECEIVER at merge time
 *                 (resources/Federation.ts's mergeRecord) on every synced row.
 *  Whitelist membership is not ownership: resources/originator-instance.ts
 *  drops submitted receiver stamps on creation and restores the stored stamps
 *  on update.
 *  Any OTHER undeclared key (in particular any pointer input) is stripped. */
export const UNDECLARED_ALLOWED = Object.freeze([
  "meta",
  "kind",
  "_originatorInstanceId",
  "_syncedFrom",
  "_syncedAt",
] as const);

/** The Memory writer whitelist and the inbound federation guard's field list.
 *  The named list repeats fields that are now declared, so the union is
 *  deduplicated while keeping schema order. */
export const MEMORY_ATTRIBUTES = Object.freeze([
  ...new Set<string>([...DECLARED_MEMORY_ATTRIBUTES, ...UNDECLARED_ALLOWED]),
] as const);
