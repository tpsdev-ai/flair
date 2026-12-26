/**
 * Restore compares archived Agent, Memory and Soul fields, excluding the server
 * stamps and derived fields below. This file imports nothing, so that the server
 * (resources/restored-skill.ts) can load it as well as the CLI. The CLI compares
 * through restore-verify.ts, which adds the rules for an Agent's `status` and for
 * a Memory in which the server redacted text.
 *
 * Memory.put() (resources/Memory.ts):
 *   - excluded: `updatedAt`, `provenance`, and `instanceToken` (new on create,
 *     stored on update).
 *   - excluded: `originatorInstanceId` (local on create, stored on update) and
 *     `_originatorInstanceId`/`_syncedFrom`/`_syncedAt` (dropped on create,
 *     stored on update; resources/originator-instance.ts).
 *   - excluded: `retrievalCount`/`lastRetrieved` (MemoryHitStat read overlay).
 *   - compared: supplied `embedding` and its `embeddingModel`. Without an
 *     embedding, exclude both when embedding text permits generation; the
 *     generated model comes from getModelId() (Memory.ts:505-544, 1750-1753).
 *   - excluded: `_safetyFlags` (the result of the content check that the server runs;
 *     resources/content-safety.ts, resources/skill-write.ts).
 *   - compared: `visibility` (defaulted on create when nullish), `createdAt`
 *     and `archived` (defaulted when nullish).
 *   - compared: `archivedAt`, `expiresAt`, `validFrom`; falsy values, including
 *     empty strings, can be replaced when archiving, writing an effective
 *     ephemeral durability, or supplying `supersedes`, respectively.
 *   - compared: `durability`; accepted skill writes force it to `persistent`
 *     (resources/skill-write.ts).
 *   - compared: the remaining listed attributes, including `meta`/`kind`.
 *
 * Soul.put() (resources/Soul.ts):
 *   - excluded: `updatedAt`, `provenance`, and `originatorInstanceId` (local on
 *     create, stored on update).
 *   - compared: `id`, `agentId`, `key`, `value`, `priority`, `metadata`,
 *     `durability`, `createdAt`.
 *
 * Agent (flair#2703), created by `restoreAgent` or updated by a PUT:
 *   - excluded: `updatedAt`, `admin` (it follows `role`), and the home and sync
 *     fields (`originatorInstanceId`, `_originatorInstanceId`, `_syncedFrom`,
 *     `_syncedAt`).
 *   - compared: the listed fields, also one that the archived row does not own:
 *     the write replaces the whole row. Only `createdAt` is then the server's.
 *     `status` is compared by its effect (restore-verify.ts): an absent one is
 *     active, a null one is deactivated.
 *
 * A Memory or Soul field is compared only when the archived row owns it;
 * conditional write transformations of compared fields still fail closed on a
 * mismatch, except redacted text that the answer to the write reports
 * (`redactedMemory` in restore-verify.ts): that text is then compared, and
 * `contentHash`, `embedding` and `embeddingModel` are not if `content` or
 * `trigger` was replaced.
 * `undefined` and `null` values compare equal; missing nested keys remain distinct;
 * objects compare with sorted keys;
 * arrays compare in order.
 */

/** The columns restore compares per table. */
export const RESTORE_PRESERVED_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Agent: Object.freeze([
    "id", "name", "displayName", "kind", "type", "status", "publicKey", "defaultTrustTier",
    "role", "runtime", "runtimeEndpoint", "subjects", "createdAt",
  ]),
  Memory: Object.freeze([
    "id", "agentId", "content", "contentHash", "trigger", "visibility",
    "tags", "durability", "source", "type",
    "createdAt", "expiresAt", "usageCount", "promotionStatus", "promotedAt",
    "promotedBy", "promotionContentHash", "archived", "archivedAt", "archivedBy", "parentId",
    "derivedFrom", "sessionId", "lastReflected", "supersedes", "subject",
    "summary", "validFrom", "validTo", "metadata", "entities",
    "meta", "kind",
  ]),
  Soul: Object.freeze([
    "id", "agentId", "key", "value", "priority", "metadata", "durability", "createdAt",
  ]),
});

/** Undefined values equal null; missing nested keys remain distinct. */
function normalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const src = value as Record<string, unknown>;
    // A list of entries, not a copy: an own `__proto__` key stays visible to
    // the comparison below (flair#2233, #2235).
    return { entries: Object.keys(src).sort().map((key) => [key, normalize(src[key])]) };
  }
  return value;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

/**
 * Compare the archived row against the restored row over the listed fields
 * and return the NAMES of the fields that differ. Values are never returned,
 * so a caller can log the mismatch without leaking record content.
 * Other tables have no compared fields and return `[]`.
 */
export function differingFields(table: string, archived: unknown, restored: unknown): string[] {
  const fields = [...(RESTORE_PRESERVED_FIELDS[table] ?? [])];
  if (!archived || typeof archived !== "object" || Array.isArray(archived)) return [];
  if (!restored || typeof restored !== "object" || Array.isArray(restored)) return [];
  const from = archived as Record<string, unknown>;
  const to = restored as Record<string, unknown>;
  if (table === "Memory") {
    const skill = Array.isArray(from.tags) && from.tags.includes("skill");
    const skillTrigger = skill && typeof from.trigger === "string" && from.trigger.length > 0;
    const embedText = skillTrigger ? from.trigger : from.content;
    if (from.embedding || !embedText) fields.push("embedding", "embeddingModel");
  }
  const mismatched: string[] = [];
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(from, field) && (table !== "Agent" || field === "createdAt")) continue;
    if (!sameValue(from[field], to[field])) mismatched.push(field);
  }
  return mismatched;
}
