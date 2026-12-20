/**
 * write-journal-confirmation.ts — which settled journal entry confirms a write
 * (flair#3489 slice 2a). Dependency-free so the predicate is pinned without
 * importing Harper (test/unit/agent-admin-mutation-3489.test.ts).
 */

/**
 * Did the journal observe a staged write's commit apply? True when any entry
 * was applied. An applied entry records observed application; it does not
 * establish every point at which a commit began or failed. A journal discards
 * its entries when the transaction callback itself threw (a proven abort); it
 * keeps them when the callback completed and the settlement failed afterwards,
 * which is an unresolved outcome, not a failure.
 */
export function journalMayHaveCommitted(entries: readonly any[]): boolean {
  return entries.some((entry) => entry?.applied === true);
}

/**
 * The journal entries for one store. */
function entriesForStore(entries: readonly any[], store: unknown): any[] {
  return entries.filter((item) => item?.operation?.store === store);
}

/**
 * The sole Agent entry for exactly `id`, or null when the journal holds no
 * Agent entry, more than one, a non-string or different key, or an entry that
 * was not applied or was skipped or superseded. Key equality is strict: a
 * numeric journal key does not match a string id.
 */
export function soleAgentEntry(entries: readonly any[], store: unknown, id: string): any | null {
  const agentEntries = entriesForStore(entries, store);
  if (agentEntries.length !== 1) return null;
  const entry = agentEntries[0];
  if (typeof entry.operation.key !== "string" || entry.operation.key !== id) return null;
  if (entry.applied !== true || entry.operation.skipped === true || entry.operation.superseded === true) return null;
  return entry;
}

/**
 * The journal entry that confirms one committed write, or null when it is
 * missing, was not applied, or was skipped or superseded. A settled
 * transaction whose entry does not confirm leaves the outcome unverifiable.
 */
export function confirmingWriteEntry(entries: readonly any[], store: unknown, key: string | number): any | null {
  const matches = entries.filter((item) => item?.operation?.store === store && item.operation.key === key);
  if (matches.length !== 1) return null;
  const entry = matches[0];
  if (entry.applied !== true || entry.operation.skipped === true || entry.operation.superseded === true) return null;
  return entry;
}
