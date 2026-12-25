import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { keepStartTime, withOwnedTransaction } from "./request-transaction.js";
import { guardStagedWrite } from "./staged-write-guard.js";

/** The narrow surface the helper needs of a Harper table: a primary-key read
 *  that accepts a context, and a full-record write that accepts one. An `update`
 *  plan needs the table's incremental `update` too. */
export interface WriteBackTable {
  get(id: string, ctx?: any): Promise<any>;
  put(row: any, ctx?: any): Promise<any>;
  update?(id: string, patch: Record<string, unknown>, ctx?: any): Promise<any>;
  /** Read by {@link WriteBackOptions.refuseChangedAtCommit}. */
  primaryStore?: any;
}

/** A call site's test-only pause: its own `txnPausePoint("<name>")` call. The
 *  pauses inside the owned transaction (`pausePoint`, `pauseAfterStage`,
 *  `confirmPoint`, `pauseBeforeCommit`) are offered the attempt's start time
 *  ({@link keepStartTime}), so a test can compare it with the version the row is
 *  stored at (flair#3491); `pausePre` and `pauseBeforeVerify` receive nothing. */
export type WriteBackPause = (facts?: { start: number }) => Promise<void> | undefined;

/** What the `plan` callback decides for the row it was handed.
 *
 * A `write` plan must supply a complete row for Harper `put`.
 * `update` writes through Harper `update`.
 * `idempotent` means re-planning from a fresh read after applying this plan
 * yields the same committed effect. Only those plans may retry after commit. */
type WriteBackEvidence =
  | { idempotent: true }
  | { idempotent: false; commitMarkerField: string };

export type WriteBackPlan =
  | ({ write: Record<string, unknown> } & WriteBackEvidence)
  | ({ update: Record<string, unknown> } & WriteBackEvidence)
  // A plan may name WHY it skipped, so a caller that maps a skip to an operator-
  // visible reason (FederationSync's skip log) can tell two skip causes apart
  // instead of labeling every skip with one hardcoded name (flair#2266). The
  // field is optional so the many plans that return a bare `{ skip: true }` are
  // unchanged; a caller reading it falls back to its own default.
  | { skip: true; reason?: string };

export interface WriteBackOptions {
  /** The request context, if any. Its transaction is detached for the owned
   *  one (withOwnedTransaction): one item's write-back commits on its own. */
  ctx?: any;
  /** Name for the refusal thrown when the row keeps changing. */
  label: string;
  /** Bounded attempts before the named refusal. Default {@link WRITE_BACK_ATTEMPTS}. */
  attempts?: number;
  onUnconfirmed?: () => void;
  expectedRow?: any;
  matches?: (row: any) => boolean;
  matchFields?: string[];
  /**
   * Before a planned write, require the in-transaction row to equal the selected
   * basis (`expectedRow` when supplied) as a WHOLE row, not only in the fields
   * {@link sameStoredRow} compares. Soul, Agent and Relationship have no
   * instanceToken or contentHash; Message has contentHash but no instanceToken
   * or agentId. Message's hash excludes mutable lifecycle fields, so an
   * identity check alone misses their changes (flair#2450).
   * The comparison spreads `row` to match the plain `{ ...selected }` basis.
   */
  wholeRow?: boolean;
  /** Check the row at the commit too ({@link guardStagedWrite}): the write applies
   *  only to the row its transaction read, else the attempt is a conflict. */
  refuseChangedAtCommit?: boolean;
  /** Test-only pause BEFORE this call's owned transaction opens — the
   *  interleaving where the other writer's transaction opens first. The call
   *  site names its point: `() => txnPausePoint("<name>")` (flair#2382). */
  pausePre?: WriteBackPause;
  /** Test-only pause between the in-transaction read/build and the write —
   *  the interleaving where this write's transaction opens first. Named at
   *  the call site, like `pausePre`. */
  pausePoint?: WriteBackPause;
  /** Test-only pause after the write is staged and before the committed-row
   *  confirmation — the interleaving where another writer commits after this
   *  write is staged. Named at the call site, like `pausePoint` (flair#2478). */
  pauseAfterStage?: WriteBackPause;
  /** Test-only pause after the committed-row confirmation and before this
   *  transaction commits — the interleaving where another writer commits
   *  between the confirmation and this write's commit. Named at the call
   *  site, like `pausePoint`. */
  confirmPoint?: WriteBackPause;
  /** Test-only pause between the final pre-commit confirmation and the owned
   *  transaction's commit — the window where a newer write can commit and
   *  Harper can drop this write's effect (flair#2653). Named at the call site,
   *  like `pausePoint`. */
  pauseBeforeCommit?: WriteBackPause;
  /** Test-only pause after commit, before reading the staged values. */
  pauseBeforeVerify?: WriteBackPause;
  /**
   * A fact the plan depended on that is not one of the written fields (an
   * embedding's text, for instance), re-checked on the committed row after the
   * commit with the written fields (flair#2478). A committed row that fails it
   * is unconfirmed, as a row that does not show the staged values is.
   */
  verifyAlso?: (committed: any) => boolean;
}

/** The fields of `expectedRow` (or of the helper's own first read) it compares
 *  with the row read inside its transaction, besides `matchFields`. */
export const WRITE_BACK_IDENTITY_FIELDS = ["id", "agentId", "instanceToken", "contentHash", "createdAt"] as const;

/**
 * Is `row` still the stored row `basis` describes? Compares the fields in
 * {@link WRITE_BACK_IDENTITY_FIELDS} — the row's id and agent, and the
 * server-stamped incarnation token, content hash and creation time. A `basis`
 * of `null` requires `row` to still be absent.
 *
 * This is the identity check the write-back helper applies, exposed so a
 * writer that cannot hand its write to the helper (one that joins a
 * request-owned transaction, e.g. Memory.put) confirms the SAME facts: before
 * it stages its write, and against the committed row after (through
 * {@link confirmCommittedRow}).
 */
export function sameStoredRow(row: any, basis: any): boolean {
  return row == null ? basis == null : basis != null &&
    String(row.id) === String(basis.id) && row.agentId === basis.agentId &&
    row.instanceToken === basis.instanceToken && row.contentHash === basis.contentHash && row.createdAt === basis.createdAt;
}

/**
 * Is `row` the same stored row as `basis` in EVERY stored field, not only the
 * identity fields {@link sameStoredRow} compares? A `meta` or `metadata` change
 * is caught here. A `basis` of `null` requires `row` to still be absent; an
 * absent `row` against a non-null `basis` is a change.
 *
 * A writer that re-PUTs a whole row verifies this at each of its pre-commit
 * checks. Memory.put's `_reindex` branch does: before flair#3476 it was built
 * from a read taken before its transaction and overwrote a concurrent `meta`
 * or `metadata` change.
 */
export function sameFullStoredRow(row: any, basis: any): boolean {
  if (row == null || basis == null) return row == null && basis == null;
  return sameStoredRow(row, basis) && isDeepStrictEqual({ ...row }, { ...basis });
}

/**
 * The named 409 for a missing row or a mismatch against the expected state.
 * Nothing was written when the refusal comes from a pre-commit check; a
 * post-commit verification refusal can follow a committed write. A writer's
 * final confirmation and its commit are separate operations, so a change
 * after the final confirmation is not covered.
 */
export function storedRowChangedRefusal(tableName: string): Response {
  return new Response(
    JSON.stringify({
      error: "stored_row_changed",
      message: `${tableName} row did not match the expected state`,
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}

/** Only the identity fields of `row`: an `expectedRow` for a caller that
 *  selects many rows before writing each back, so it need not hold them whole. */
export function writeBackIdentity(row: Record<string, any>): Record<string, unknown> {
  const identity: Record<string, unknown> = {};
  for (const field of WRITE_BACK_IDENTITY_FIELDS) identity[field] = row[field];
  return identity;
}

/** Attempts of a write-back before it gives up on a row that keeps changing. */
export const WRITE_BACK_ATTEMPTS = 3;

/**
 * Test-only: record attempt starts and settled outcomes when fault injection
 * is armed and a pause directory is configured.
 */
function noteTestAttempt(label: string, id: string, attempt: number, outcome?: "applied" | "skipped" | "refused" | "unconfirmed"): void {
  if (process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION !== "1") return;
  const dir = process.env.FLAIR_TEST_PAUSE_DIR;
  if (!dir) return;
  try {
    appendFileSync(join(dir, "attempts.write-back"), `${label}\t${id}\t${attempt}${outcome ? `\t${outcome}` : ""}\n`);
  } catch {
    // Append errors are ignored.
  }
}

/**
 * The helper's named failure. `outcome: "conflict"`: a check before the commit
 * aborted the transaction, so this attempt committed no write. `outcome:
 * "unconfirmed"`: the transaction's commit resolved, but a fresh committed read
 * did not show the staged values (or could not be read), so whether the write
 * landed is unknown.
 */
export class WriteBackConflictError extends Error {
  readonly id: string;
  constructor(label: string, id: string, attempts: number, readonly outcome: "conflict" | "unconfirmed" = "conflict") {
    super(`${label}: row ${id}; ${outcome}: ${outcome === "conflict" ? "write aborted; no write committed by this attempt" : "staged values unconfirmed after commit"} (${attempts} attempts)`);
    this.name = "WriteBackConflictError";
    this.id = id;
  }
}

/** Aborts the write's transaction: the COMMITTED row, re-read after the write
 *  was staged, is no longer the one the write is over. Inside the helper it
 *  never escapes (it is retried, then named by {@link WriteBackConflictError});
 *  a writer that runs {@link confirmCommittedRow} itself (Memory.put) catches it
 *  outside its transaction and answers with {@link storedRowChangedRefusal}. */
export class CommittedRowChanged extends Error {
  /** The answer when it leaves a commit Harper runs for the request, past any catch here. */
  readonly statusCode = 409;
  readonly code = "stored_row_changed";
  /** Private, so that no copy, answer or log of the error carries it. */
  readonly #row: any;
  constructor(row?: any) {
    super("committed row changed after the write was staged");
    this.name = "CommittedRowChanged";
    this.#row = row;
  }
  /** The row the refused write was over, null for none (guardStagedWrite names it). */
  get row(): any { return this.#row; }
}

/**
 * The committed-row confirmation the write-back helper runs once its write is
 * staged and before its transaction commits: re-read the COMMITTED row and
 * throw {@link CommittedRowChanged} unless `same(committed)` holds. The
 * transaction must then abort so the staged write is discarded: an owned
 * transaction aborts when the throw leaves its callback; a caller that joined
 * a request-owned transaction aborts it itself (Memory.put does).
 *
 * The read is an EXPLICIT fresh context, never contextless: a contextless read
 * joins the caller's transaction and sees its old snapshot or its staged write.
 * Harper has no compare-and-set on a table write, so a change committed after
 * this read and before the commit is not seen by it; {@link guardStagedWrite}
 * checks the row at the commit itself.
 *
 * Exported so a writer that cannot hand its write to the helper (Memory.put,
 * which can join a request-owned transaction) runs the same re-read with its
 * own predicate.
 */
export async function confirmCommittedRow(
  table: Pick<WriteBackTable, "get">,
  id: string,
  same: (committed: any) => boolean,
): Promise<void> {
  const committed = await table.get(id, {});
  if (!same(committed)) throw new CommittedRowChanged();
}

/** The MemoryGrant surface the committed grant re-check reads: a scoped
 *  search that accepts a context. */
export interface GrantReadTable {
  search(query: any, ctx?: any): AsyncIterable<any>;
}

/**
 * The name for a close whose authorizing "write" grant is gone at the
 * committed-state re-check (flair#2333 H10 / flair#2511). The two closes share
 * the re-check ({@link writeGrantHeld}) and this name, but only the
 * skill-version close answers its caller with it. The skill-version close
 * (skill-version-write.ts) returns {@link grantedCloseRevokedRefusal}, a 409
 * carrying this code. The non-skill close (Memory.ts closeSupersededRecord) runs
 * after its successor is written and throws {@link GrantedCloseRevoked}, which
 * its caller logs: the predecessor stays open, the successor stays written, and
 * the caller's response is a success.
 */
export const GRANTED_CLOSE_REVOKED = "granted_close_revoked";

/** The skill-version close's named 409 for a close whose authorizing "write"
 *  grant is gone at the committed-state re-check. Returned from inside the
 *  version transaction, which then rolls back: nothing is written. */
export function grantedCloseRevokedRefusal(): Response {
  return new Response(
    JSON.stringify({
      error: GRANTED_CLOSE_REVOKED,
      message: "the write grant authorizing this close was revoked; not written",
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}

/** Aborts the non-skill close's owned transaction (Memory.ts
 *  closeSupersededRecord): the "write" grant that authorized a cross-agent close
 *  is gone on committed state (flair#2333 H10). The predecessor is not closed;
 *  the caller logs this after its successor is already written. */
export class GrantedCloseRevoked extends Error {
  constructor() {
    super(`${GRANTED_CLOSE_REVOKED}: the write grant authorizing the close was revoked`);
    this.name = "GrantedCloseRevoked";
  }
}

/**
 * Does `table` hold a "write" grant from `ownerId` to `granteeId`? A caller that
 * re-checks on committed state passes an explicit fresh context (`{}`) rather
 * than its own transaction — the same discipline {@link confirmCommittedRow}
 * applies to a row. Fail-closed: a search that rejects reads as no grant, so an
 * unreadable grant does not close the owner's row.
 *
 * The committed-state grant re-check both closes run after staging a
 * grant-authorized cross-agent close: the non-skill close (Memory.ts
 * closeSupersededRecord, flair#2333 H10) and the shared skill-version writer
 * (skill-version-write.ts, flair#2511), whose every caller passes the grant a
 * cross-agent close stands on.
 */
export async function writeGrantHeld(
  table: GrantReadTable,
  granteeId: string,
  ownerId: string,
  ctx?: any,
): Promise<boolean> {
  try {
    for await (const grant of table.search({
      conditions: [
        { attribute: "granteeId", comparator: "equals", value: granteeId },
        { attribute: "ownerId", comparator: "equals", value: ownerId },
      ],
    }, ctx)) {
      if (grant?.scope === "write") return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** The shared helper's own signature — so a migration can inject a plain fake
 *  in unit tests (embedding-stamp's DI style) while production uses the real,
 *  transaction-owning one. */
export type WriteBackFn = typeof writeBackCommittedRow;

/**
 * Write an incremental update of exactly `patch`'s fields, in the caller's
 * transaction. Refuses by name when the table cannot write incrementally
 * (a fake or a stub without `update`): falling back to a full-row `put` here
 * would reintroduce the very full-row write this helper's `update` plan exists
 * to avoid.
 */
async function applyFieldUpdate(
  table: WriteBackTable,
  id: string,
  patch: Record<string, unknown>,
  ctx: any,
): Promise<void> {
  if (typeof table.update !== "function") {
    throw new Error("write-back: the table has no incremental update; refusing to fall back to a full-row put");
  }
  await table.update(id, patch, ctx);
}

export async function writeBackCommittedRow(
  table: WriteBackTable,
  id: string,
  plan: (row: any) => WriteBackPlan | Promise<WriteBackPlan>,
  opts: WriteBackOptions,
): Promise<WriteBackPlan> {
  const attempts = opts.attempts ?? WRITE_BACK_ATTEMPTS;
  const selected = "expectedRow" in opts ? opts.expectedRow : await table.get(id, {});
  const basis = selected == null ? selected : { ...selected };
  const sameTarget = (row: any) => {
    if (row == null) return basis == null;
    if (basis == null) return false;
    return sameStoredRow(row, basis) &&
      (!opts.wholeRow || isDeepStrictEqual({ ...row }, basis)) &&
      (opts.matchFields ?? []).every((field) => isDeepStrictEqual(row[field], basis[field]));
  };
  if (opts.pausePre) {
    const pre = opts.pausePre();
    if (pre) await pre;
  }
  for (let attempt = 1; ; attempt++) {
    noteTestAttempt(opts.label, id, attempt);
    let decision: WriteBackPlan;
    let writeId: string | undefined;
    // Loaded here: write-journal imports harper, which this module does not need otherwise.
    const journal = opts.refuseChangedAtCommit ? new (await import("./write-journal.js")).WriteJournal() : undefined;
    try {
      const attempted = () => withOwnedTransaction<WriteBackPlan>(opts.ctx, async (c) => {
        const row = await table.get(id, c);
        // Keep this attempt's start time: a write staged after the floor has
        // passed this read's time can otherwise land above a newer committed
        // write (flair#3491).
        const start = keepStartTime(c);
        if (opts.matches && !opts.matches(row)) return { skip: true };
        const decision = await plan(row);
        if ("skip" in decision) return decision;
        if (!sameTarget(row)) throw new WriteBackConflictError(opts.label, id, attempt);
        // Test-only: inert unless the fault-injection opt-in is armed.
        if (opts.pausePoint) {
          const pause = opts.pausePoint({ start });
          if (pause) await pause;
        }
        let values = "update" in decision ? decision.update : decision.write;
        if (!decision.idempotent) {
          if (!decision.commitMarkerField) throw new Error("write-back: non-idempotent plans require a commit marker field");
          writeId = randomUUID();
          values = { ...values, [decision.commitMarkerField]: writeId };
        }
        if ("update" in decision) await applyFieldUpdate(table, id, values, c);
        else await table.put(values, c);
        if (opts.pauseAfterStage) {
          const staged = opts.pauseAfterStage({ start });
          if (staged) await staged;
        }
        await confirmCommittedRow(table, id, (committed) => isDeepStrictEqual(committed, row));
        if (opts.confirmPoint) {
          const confirmed = opts.confirmPoint({ start });
          if (confirmed) await confirmed;
        }
        if (journal) await guardStagedWrite(journal, table.primaryStore, id, row ?? null, Infinity);
        // Test-only: holds this write after its last pre-commit confirmation,
        // before the transaction commits (flair#2653).
        if (opts.pauseBeforeCommit) {
          const pause = opts.pauseBeforeCommit({ start });
          if (pause) await pause;
        }
        return decision;
      });
      decision = await (journal ? journal.run(attempted) : attempted());
    } catch (err) {
      noteTestAttempt(opts.label, id, attempt, "refused");
      if (!(err instanceof CommittedRowChanged)) throw err;
      if (attempt >= attempts) throw new WriteBackConflictError(opts.label, id, attempts);
      continue;
    }
    if ("skip" in decision) {
      noteTestAttempt(opts.label, id, attempt, "skipped");
      return decision;
    }
    // flair#2653: the transaction's commit is not proof that the write landed.
    // A newer write committing in the window above can make Harper resolve the
    // commit while discarding this write. Re-read the committed store in a
    // fresh context; an unreadable read is a failure, never a pass.
    if (opts.pauseBeforeVerify) {
      const pause = opts.pauseBeforeVerify();
      if (pause) await pause;
    }
    let committed: any;
    try {
      committed = await table.get(id, {});
    } catch (err) {
      opts.onUnconfirmed?.();
      noteTestAttempt(opts.label, id, attempt, "unconfirmed");
      if (!decision.idempotent) throw new WriteBackConflictError(opts.label, id, attempt, "unconfirmed");
      throw err;
    }
    if (!committedShowsWrite(committed, basis, decision, writeId) || (opts.verifyAlso !== undefined && !opts.verifyAlso(committed))) {
      opts.onUnconfirmed?.();
      noteTestAttempt(opts.label, id, attempt, "unconfirmed");
      if (!decision.idempotent) throw new WriteBackConflictError(opts.label, id, attempt, "unconfirmed");
      if (attempt >= attempts) throw new WriteBackConflictError(opts.label, id, attempts, "unconfirmed");
      continue;
    }
    noteTestAttempt(opts.label, id, attempt, "applied");
    return decision;
  }
}

/** The committed store's answer to a post-commit verification. */
export type CommittedWriteVerdict = "shown" | "mismatch" | "unreadable";

/**
 * Does `committed` show the write `identity` describes with every `fields`
 * entry at its staged value? The identity check is {@link sameStoredRow}.
 */
export function committedShowsFields(committed: any, identity: any, fields: Record<string, unknown>): boolean {
  return sameStoredRow(committed, identity) &&
    Object.entries(fields).every(([field, value]) => isDeepStrictEqual(committed?.[field], value));
}

/**
 * Read `id` in a fresh committed context (never contextless) and report whether
 * it shows the write: the row is still `identity`'s row and every named field
 * holds its staged value. A failed read is `unreadable`, never `shown`.
 *
 * The post-commit shape a writer outside {@link writeBackCommittedRow} uses:
 * after its owned transaction resolves, a newer write that committed in the
 * final-confirmation-to-commit window may have discarded this write's effect
 * while the commit still resolved (flair#2653, flair#2656).
 *
 * `also` re-checks a fact the decision depended on that is not one of the
 * written fields — a re-embed's text basis, for instance.
 */
export async function verifyCommittedFields(
  table: Pick<WriteBackTable, "get">,
  id: string,
  identity: any,
  fields: Record<string, unknown>,
  also?: (committed: any) => boolean,
): Promise<CommittedWriteVerdict> {
  let committed: any;
  try {
    committed = await table.get(id, {});
  } catch {
    return "unreadable";
  }
  if (committed == null) return "mismatch";
  return (also === undefined || also(committed)) && committedShowsFields(committed, identity, fields) ? "shown" : "mismatch";
}

// Harper assigns these timestamps; they are not staged application fields.
export const HARPER_MANAGED_FIELDS = ["__createdtime__", "__updatedtime__"] as const;

/**
 * A copy of `row` without {@link HARPER_MANAGED_FIELDS}: the application fields
 * of a row staged by spreading a stored row, as the `fields` a caller hands
 * {@link verifyCommittedFields}. Every other field is kept; `row` is unchanged.
 */
export function withoutHarperManagedFields(row: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...row };
  for (const field of HARPER_MANAGED_FIELDS) delete fields[field];
  return fields;
}

/**
 * Does the committed row show this attempt's write? Its identity is the row
 * this attempt wrote — for an update, the basis with every identity field the
 * update itself stages replaced by the staged value; each field the plan wrote
 * holds its staged value, and a non-idempotent plan is confirmed by this
 * attempt's commit marker (`writeId`), not by value equality.
 */
function committedShowsWrite(committed: any, basis: any, decision: WriteBackPlan, writeId?: string): boolean {
  if ("skip" in decision) return true;
  if (!decision.idempotent && committed?.[decision.commitMarkerField] !== writeId) return false;
  if ("update" in decision) {
    // An update may change an identity field (the federation merge carries the
    // inbound contentHash). The committed row must then show the staged value
    // of every identity field the update names, and the basis value of the
    // others.
    const identity: Record<string, any> = basis == null ? basis : { ...basis };
    if (identity != null) {
      for (const field of WRITE_BACK_IDENTITY_FIELDS) {
        if (Object.hasOwn(decision.update, field)) identity[field] = decision.update[field];
      }
    }
    if (!sameStoredRow(committed, identity)) return false;
    return Object.entries(decision.update).every(([field, value]) => (!decision.idempotent && field === decision.commitMarkerField) || isDeepStrictEqual(committed?.[field], value));
  }
  if (!sameStoredRow(committed, decision.write)) return false;
  const managed = new Set<string>(HARPER_MANAGED_FIELDS);
  return Object.entries(decision.write).every(([field, value]) => managed.has(field) || (!decision.idempotent && field === decision.commitMarkerField) || isDeepStrictEqual(committed?.[field], value)) &&
    Object.keys(committed).every((field) => managed.has(field) || Object.hasOwn(decision.write, field) || (!decision.idempotent && field === decision.commitMarkerField));
}
