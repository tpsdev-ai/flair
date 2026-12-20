/**
 * write-journal-confirmation.ts — which settled journal entry confirms a write
 * (flair#3489 slice 2a). Dependency-free so the predicate is pinned without
 * importing Harper (test/unit/agent-admin-mutation-3489.test.ts).
 *
 * A journal entry records observed `stagedEntry` application separately from
 * the owned callback's completion; neither proves durable settlement, so the
 * handler fences on its own completion flag instead of inferring settlement
 * from these entries.
 */

/** The journal entries for one store. */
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
