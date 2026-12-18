/**
 * The five Memory fields protected by the server's authority guard: the
 * promotion verdict, its content hash and the write-back marker.
 * `memory.update(..., { preserveHistory: true })` leaves these fields off the
 * new record it sends.
 */
export const MEMORY_AUTHORITY_FIELDS = [
  "promotionStatus",
  "promotedAt",
  "promotedBy",
  "promotionContentHash",
  "writeBackWriteId",
] as const;

/** The MemoryCandidate fields protected by the server's authority guard. */
export const MEMORY_CANDIDATE_AUTHORITY_FIELDS = ["promotedRowId", "promotedRowInstanceToken"] as const;

/** The body of the authority guard's 403 refusal for `field`. */
export function authorityFieldRefusalBody(field: string): string {
  const workflow = field === "writeBackWriteId" ? "write-back" : "the promotion workflow";
  return JSON.stringify({ error: `forbidden: ${field} is set by ${workflow}` });
}

/**
 * The field named by an authority-guard refusal: `status` is 403 and `body` is
 * the guard's refusal body for a field of either list above. Null for any
 * other status or body.
 */
export function authorityFieldRefused(status: number, body: string): string | null {
  if (status !== 403) return null;
  for (const field of [...MEMORY_AUTHORITY_FIELDS, ...MEMORY_CANDIDATE_AUTHORITY_FIELDS]) {
    if (body === authorityFieldRefusalBody(field)) return field;
  }
  return null;
}
