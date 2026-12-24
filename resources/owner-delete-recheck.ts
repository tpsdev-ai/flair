/**
 * owner-delete-recheck.ts — the confirmation a non-admin owner-scoped delete
 * runs before it removes a row (flair#2355).
 *
 * A non-admin delete reads the stored row, decides the caller owns it, then
 * deletes it. Harper 5.2.8 has no compare-and-set on a table write: a
 * transaction does not fail when a row it read is changed by another write
 * before it commits; Harper applies both writes, ordered by transaction
 * timestamp. So an owner change committed between that read and the
 * confirmation read below — an admin/internal write, or a raw table write, as
 * an operator or a migration would make — would let the delete remove a row
 * that is no longer the caller's.
 *
 * This helper runs the read and the delete in ONE transaction the call OWNS
 * (withOwnedTransaction), re-reads the row there, and, for a non-admin caller,
 * pauses (a test-only point) between that read and the delete and re-reads the
 * COMMITTED row before the delete is staged. A row whose owner had changed by
 * that confirmation read is refused (`owner_changed`) and not deleted; a row
 * absent at the first read is reported absent. The transaction keeps the start
 * time of its first read (keepStartTime), so its delete cannot land above
 * a write with a later version. Harper drops such a delete silently, so the
 * helper reads the stored row after commit in a fresh context: presence is
 * refused (`stored_row_changed`), whether the delete was dropped or the id
 * was stored again since. An unreadable read is an error.
 * A write that started earlier can commit after the confirmation read. The
 * delete then aborts (guardStagedWrite), and the same read after it answers: a
 * row still stored is refused (`stored_row_changed`), and a row that is gone is
 * reported deleted, whichever write removed it.
 *
 * The owner field is immutable to a non-admin's own writes
 * (guardOwnerFieldImmutable, resources/owner-field-guard.ts), so the change this
 * confirmation catches comes from an admin or internal write, or a raw table
 * write — the writers that can re-point a stored row's owner.
 *
 * The pre-staging owner confirmation runs while the owned transaction is open,
 * in an EXPLICIT fresh context (`{}`), never contextless: a contextless read joins the
 * request's ambient operation transaction and reads that transaction's pinned
 * read snapshot (flair#2147), and a by-id read on the request Resource
 * instance reads that instance's request-time entry.
 */
import { keepStartTime, withOwnedTransaction } from "./request-transaction.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { CommittedRowChanged } from "./write-back.js";
import { WriteJournal } from "./write-journal.js";
import { guardStagedWrite } from "./staged-write-guard.js";

/** The named error for a delete refused because the row's owner changed (flair#2355). */
export const OWNER_CHANGED_ERROR = "owner_changed";

/** The named error for a delete with a row present after commit (flair#3524). */
export const STORED_ROW_CHANGED_ERROR = "stored_row_changed";

/** The named 409 for a delete refused because an owner confirmation failed. */
export function ownerChangedRefusal(tableName: string): Response {
  return new Response(
    JSON.stringify({
      error: OWNER_CHANGED_ERROR,
      message: `${tableName} owner confirmation failed; not deleted`,
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}

/** The named 409 for a delete with a row present after commit (flair#3524). */
export function storedRowChangedRefusal(tableName: string): Response {
  return new Response(
    JSON.stringify({
      error: STORED_ROW_CHANGED_ERROR,
      message: `a ${tableName} row is present after the delete; the deletion could not be confirmed`,
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}

/**
 * The error a delete throws when the post-commit confirmation read itself
 * fails: an unreadable confirmation is never a success (flair#3524).
 */
export class StoredRowConfirmationError extends Error {
  constructor(readonly tableName: string, readonly id: string, cause: unknown) {
    super("stored row confirmation read failed", { cause });
    this.name = "StoredRowConfirmationError";
  }
}

/** The raw table seam the confirmation reaches, injectable for unit tests. */
export interface OwnerDeleteTable {
  get(id: string, context?: unknown): Promise<Record<string, unknown> | null>;
  delete(id: string, context?: unknown): Promise<unknown>;
  /** The table's store, for the version comparison at the commit. */
  primaryStore: any;
}

export type OwnerDeleteOutcome =
  | { kind: "deleted"; result: unknown }
  | { kind: "absent" }
  | { kind: "refused"; response: Response };

export interface OwnerDeleteSpec {
  table: OwnerDeleteTable;
  /** The table's name, for the refusal body. */
  tableName: string;
  /** The resolved id of the row to delete. */
  id: string;
  /** The attribute naming the owning principal. */
  ownerField: string;
  /** The authenticated non-admin caller. */
  callerId: string;
  /** The in-transaction pause point (between the ownership read and the delete). */
  point: string;
}

/**
 * Delete `spec.id` in a transaction this call owns, refusing when the row read
 * at the re-read or at the confirmation read has an owner other than
 * `spec.callerId` (flair#2355).
 *
 * Returns `deleted` with the table delete's result, `absent` when the first
 * read finds no row (the caller decides the no-op), or `refused` with the
 * named 409 when the stored or confirmed row's owner is not the caller, or
 * a row is present after the commit or the abort. Changes after that read
 * remain unobserved.
 * A delete whose row exists but reports no success throws rather than a silent
 * partial.
 */
export async function deleteOwnedRow(ctx: unknown, spec: OwnerDeleteSpec): Promise<OwnerDeleteOutcome> {
  const journal = new WriteJournal();
  const outcome = await journal.run(() => withOwnedTransaction(ctx, async (c) => {
    const stored = await spec.table.get(spec.id, c);
    if (!stored) return { kind: "absent" } as OwnerDeleteOutcome;
    // Keep the transaction's read time as its start time: a delete staged after
    // the timestamp floor has passed this read's time can otherwise land above a
    // write with a later version (flair#3491, #3520, #3524).
    const start = keepStartTime(c);
    if (stored[spec.ownerField] !== spec.callerId) {
      return { kind: "refused", response: ownerChangedRefusal(spec.tableName) } as OwnerDeleteOutcome;
    }
    // Test-only: valid names are inert unless fault injection is enabled and armed.
    const pause = txnPausePoint(spec.point);
    if (pause) await pause;
    // Confirmation read: the committed row in an explicit fresh context (see
    // this module's header — never contextless).
    const confirmed = await spec.table.get(spec.id, {});
    if (confirmed && confirmed[spec.ownerField] !== spec.callerId) {
      return { kind: "refused", response: ownerChangedRefusal(spec.tableName) } as OwnerDeleteOutcome;
    }
    const result = await spec.table.delete(spec.id, c);
    if (result !== true) throw new Error(`${spec.tableName} row delete was not confirmed`);
    // The ownership decision is about the row read above. A write that started
    // before this transaction and committed since aborts the delete.
    await guardStagedWrite(journal, spec.table.primaryStore, spec.id, stored, start);
    // Test-only: the guard is in place and the commit has not run.
    const guarded = txnPausePoint("owner-delete-guarded");
    if (guarded) await guarded;
    return { kind: "deleted", result } as OwnerDeleteOutcome;
  })).catch((err): OwnerDeleteOutcome => {
    // Aborted: the read below tells a changed row from one that is gone.
    if (err instanceof CommittedRowChanged) return { kind: "deleted", result: true };
    throw err;
  });
  if (outcome.kind !== "deleted") return outcome;
  // A row found after commit may mean the delete was dropped or the id was
  // stored again since. Presence leaves the deletion unconfirmed.
  let remaining: Record<string, unknown> | null;
  try {
    remaining = await spec.table.get(spec.id, {});
  } catch (err) {
    throw new StoredRowConfirmationError(spec.tableName, spec.id, err);
  }
  if (remaining) return { kind: "refused", response: storedRowChangedRefusal(spec.tableName) };
  return outcome;
}
