/**
 * The Memory fields the server sets itself: the promotion verdict and its
 * content hash, and the write-back marker. The server's authority guard
 * enforces this list, and `memory.update(..., { preserveHistory: true })`
 * leaves these fields off the new record.
 */
export const MEMORY_AUTHORITY_FIELDS = [
  "promotionStatus",
  "promotedAt",
  "promotedBy",
  "promotionContentHash",
  "writeBackWriteId",
] as const;

/**
 * The field named in a 403 body from the server's authority guard
 * (`{"error":"forbidden: <field> is set by ..."}`), or null for any other body.
 */
export function authorityFieldRefused(body: string): string | null {
  let error: unknown;
  try {
    error = (JSON.parse(body) as { error?: unknown } | null)?.error;
  } catch {
    return null;
  }
  if (typeof error !== "string") return null;
  return /^forbidden: ([A-Za-z]+) is set by (?:the promotion workflow|write-back)$/.exec(error)?.[1] ?? null;
}
