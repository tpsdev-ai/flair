/**
 * agent-create.ts — create an Agent row and one companion row together
 * (flair#3489 slice 2c-iii). The first caller is the MCP handler's
 * just-in-time principal: a login's first tool call writes an Agent row and its
 * `Credential(kind:"idp")` row, and neither may land without the other.
 *
 * This is NOT the administrator command (resources/AgentAdminMutation.ts): it
 * applies no roster rule, writes no write-back fields, answers no HTTP status
 * and takes no request context. Its caller has already decided the two rows and
 * stamped them; this function only makes the pair atomic and reports what it
 * found.
 *
 * Outcomes (never thrown):
 *   created     both rows are stored;
 *   occupied    a row already existed under the companion row's id; nothing was
 *               written, and the stored row is returned;
 *   not_created nothing was written, with a reason;
 *   unknown     the commit may have begun and the pair could not be confirmed;
 *               the Agent id is fenced (agent-write-lock.ts).
 */
import { withAgentWriteLock, markAgentWriteOutcomeUnknown } from "./agent-write-lock.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { WriteJournal } from "./write-journal.js";
import { soleAgentEntryForBasis } from "./write-journal-confirmation.js";
import { committedShowsFields } from "./write-back.js";
import { txnPausePoint } from "./txn-pause-point.js";

/** One table plus the record to create in it. */
export interface CreateTableRow {
  table: { primaryStore?: unknown; get(id: string, ctx?: any): Promise<any>; create(record: any, ctx?: any): Promise<any> };
  record: any;
}

export type AgentCreateOutcome =
  | { kind: "created" }
  | { kind: "occupied"; stored: any }
  | { kind: "not_created"; reason: string }
  | { kind: "unknown" };

/**
 * The guard's error: a row was stored under this id by the time the staged
 * create committed. Harper checks a create for "already exists" when it is
 * staged; this is the same answer at the commit, raised by this module so a
 * caller can tell it from a failure before the commit.
 */
export class AgentRowStagedError extends Error {
  constructor(id: string) {
    super(`a row already exists under '${id}' at commit`);
    this.name = "AgentRowStagedError";
  }
}

/** The first line of a reason, cut to 200 characters. */
function reasonLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split("\n")[0] ?? "").slice(0, 200);
}

export async function createAgentWithRow(agent: CreateTableRow, also: CreateTableRow): Promise<AgentCreateOutcome> {
  const id = agent.record?.id;
  const pairs: readonly (readonly [CreateTableRow["table"], any])[] = [
    [agent.table, agent.record],
    [also.table, also.record],
  ];
  let journal: WriteJournal | undefined;
  let stagedEntries: any[] = [];
  let commitMayHaveBegun = false;
  try {
    const outcome = await withAgentWriteLock(agent.table.primaryStore, id, async (signal) => {
      journal = new WriteJournal();
      const result = await journal.run(() =>
        withOwnedTransaction({}, async (c: any) => {
          const stored = await also.table.get(also.record.id, c);
          if (stored != null) return { kind: "occupied" as const, stored };

          for (const [table, record] of pairs) await table.create(record, c);

          // One staged entry per store, under exactly this id. The checks are
          // separate so a write to a third table (or a second one to either)
          // cannot pass unexamined.
          for (const [table, record] of pairs) {
            const entries = journal!.entries.filter((entry: any) => entry?.operation?.store === table.primaryStore);
            if (entries.length !== 1 || typeof entries[0].operation.key !== "string" || entries[0].operation.key !== record.id) {
              throw new Error(`the staged create for '${record.id}' is not exactly one operation for that id`);
            }
            if (entries[0].operation.skipped === true) throw new Error(`the staged create for '${record.id}' was skipped`);
            stagedEntries = [...stagedEntries, entries[0]];
          }

          // A row stored under either id between staging and the commit is
          // refused here, before Harper applies it. The second argument is the
          // entry stored at that moment; absent means nothing is stored.
          for (const entry of stagedEntries) {
            const operation = entry.operation;
            const commit = operation.commit;
            operation.commit = (...args: any[]) => {
              if (args[1]?.value != null) throw new AgentRowStagedError(String(operation.key));
              return commit.apply(operation, args);
            };
          }

          const beforeCommit = txnPausePoint("agent-create-before-commit", process.env, undefined, { id });
          if (beforeCommit) await beforeCommit;
          if (signal.aborted) throw new Error("the hold limit expired before the commit");
          commitMayHaveBegun = true;
          return { kind: "created" as const };
        }),
      );
      return result;
    });

    if (outcome.kind !== "done") return { kind: "not_created", reason: `the Agent write lock answered ${outcome.kind}` };
    if (outcome.value.kind === "occupied") return { kind: "occupied", stored: outcome.value.stored };
  } catch (err) {
    // The guard proves the commit was refused before it applied: nothing was
    // written, and no fence is set.
    if (err instanceof AgentRowStagedError) return { kind: "not_created", reason: err.message };
    if (!commitMayHaveBegun) return { kind: "not_created", reason: reasonLine(err) };
    markAgentWriteOutcomeUnknown(id);
    return { kind: "unknown" };
  }

  try {
    const settled = txnPausePoint("agent-create-settled", process.env, undefined, { id });
    if (settled) await settled;
    for (let index = 0; index < pairs.length; index++) {
      const [table, record] = pairs[index];
      const entry = soleAgentEntryForBasis(journal!.entries, table.primaryStore, record.id, null);
      if (entry === null || entry !== stagedEntries[index]) {
        markAgentWriteOutcomeUnknown(id);
        return { kind: "unknown" };
      }
      const committed = await table.get(record.id, {});
      if (committed == null || !committedShowsFields(committed, record, record)) {
        markAgentWriteOutcomeUnknown(id);
        return { kind: "unknown" };
      }
    }
    return { kind: "created" };
  } catch {
    markAgentWriteOutcomeUnknown(id);
    return { kind: "unknown" };
  }
}
