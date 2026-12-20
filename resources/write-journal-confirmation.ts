/**
 * write-journal-confirmation.ts — which settled journal entry confirms a write
 * (flair#3489 slice 2a). Dependency-free so the predicate is pinned without
 * importing Harper (test/unit/agent-admin-mutation-3489.test.ts).
 */

/**
 * The journal entry that confirms one committed write, or null when it is
 * missing, was not applied, or was skipped or superseded. A settled
 * transaction whose entry does not confirm leaves the outcome unverifiable.
 */
export function confirmingWriteEntry(entries: readonly any[], store: unknown, key: string | number): any | null {
  const entry = entries.find((item) => item?.operation?.store === store && String(item.operation.key) === String(key));
  if (!entry || entry.applied !== true || entry.operation.skipped === true || entry.operation.superseded === true) return null;
  return entry;
}
