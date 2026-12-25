/**
 * changed-row-repeat.ts — the second and third run of a Memory write whose row
 * changed between its read and its commit (flair#3524). The guard that refuses
 * such a commit is resources/staged-write-guard.ts.
 */
import { databases } from "harper";
import { CommittedRowChanged, storedRowChangedRefusal } from "./write-back.js";
import type { MemoryLockOutcome } from "./memory-write-lock.js";
import { isSkillWrite } from "./skill-write.js";
import { txnPausePoint } from "./txn-pause-point.js";

/** Clone object bodies for lock retries (flair#2950). */
export function replayWriteBody(content: any): any {
  return content === null || typeof content !== "object" ? content : structuredClone(content);
}

/** Check object bodies before the runs of a PUT, a PATCH, a named-id POST and a POST to FeedMemories. */
export function uncloneableWriteBodyResponse(content: any): Response | null {
  if (content === null || typeof content !== "object") return null;
  try {
    structuredClone(content);
    return null;
  } catch {
    return Response.json({
      error: "memory_body_uncloneable",
      message: "the write body must be clonable for a lock retry; it carries a value that is not",
    }, { status: 400 });
  }
}

/** A row's incarnation token, or null when it carries none (a legacy row). */
export function storedInstanceToken(row: any): string | null {
  return row && typeof row.instanceToken === "string" && row.instanceToken.length > 0 ? row.instanceToken : null;
}

/** Runs of one Memory write while a row it writes keeps changing (flair#3524). */
const MEMORY_WRITE_RUNS = 3;

/** On the 409 of a run that stored nothing: its own row as it read it (null for none), the row that changed, whether
 *  the write replaces its own row, and the other memory it closes, if it read that. A new skill version and a skill
 *  delete replace no row: they close the one that changed, whatever its text is. */
const CHANGED_ROW: unique symbol = Symbol("flair.memoryChangedRow");
export function changedRowRefusal(own: any, changed: any, replaces = true, closes?: any): Response {
  return Object.assign(storedRowChangedRefusal("Memory"), { [CHANGED_ROW]: { own: own ?? null, changed, replaces, closes: replaces ? closes : changed } });
}

/** {@link changedRowRefusal} for a guard's refusal that left a skill writer; any other error goes on. */
export function refuseChangedRow(err: unknown, own: any, replaces: boolean): Response {
  if (!(err instanceof CommittedRowChanged)) throw err;
  return changedRowRefusal(own, err.row, replaces);
}

/** Is `row` the same memory as `basis`: the same owner and incarnation token, both present, and still a skill if it
 *  was one? A run that finds no skill would write an ordinary memory: over the row's text, not next to it. */
export function sameMemory(row: any, basis: any): boolean {
  const token = storedInstanceToken(basis);
  return token !== null && !!basis.agentId && row?.agentId === basis.agentId && row.instanceToken === token &&
    (!isSkillWrite(basis) || isSkillWrite(row));
}

/** What a repeated run must find: the own row of the run before, its text when the request sends one, and the other memory it closes. */
export interface RepeatBasis { own: any; sendsText: boolean; closes?: any }
export function repeatMayWrite(basis: RepeatBasis | undefined, row: any): boolean {
  if (!basis) return true;
  if (basis.own === null) return row == null;
  return sameMemory(row, basis.own) && (!basis.sendsText || row.content === basis.own.content);
}

/**
 * Run a Memory write (`run` takes the lock), and run it again when a row it
 * writes changed between its read and its commit (flair#3524). The id lock keeps
 * this process's other writes of `id` out, not an operation on the
 * table, a write from another node or a write of the memory it closes. Each run
 * reads, checks and builds the whole write again from a fresh copy of the body.
 * Only a change of the same memory is repeated; every other one, and the last
 * run's, keeps its 409.
 */
export async function repeatChangedWrite<T>(
  verb: string, id: string, content: any, pristine: any,
  run: (body: any, basis?: RepeatBasis) => Promise<MemoryLockOutcome<T>>,
): Promise<MemoryLockOutcome<T>> {
  let outcome = await run(content);
  for (let attempt = 2; attempt <= MEMORY_WRITE_RUNS; attempt++) {
    const refused = outcome.kind === "done" ? (outcome.value as any)?.[CHANGED_ROW] : undefined;
    if (!refused?.changed) return outcome;
    const sendsText = refused.replaces && typeof pristine?.content === "string";
    const now = await (databases as any).flair.Memory.get(String(refused.changed.id), {}).catch(() => null);
    if (!sameMemory(now, refused.changed)) return outcome;
    const ownChanged = refused.own && String(refused.changed.id) === String(refused.own.id);
    // The request's own text would replace a changed one: no other run.
    if (sendsText && ownChanged && now.content !== refused.own.content) return outcome;
    console.warn("[Memory] %s %s: a stored row changed before the commit; run %d", verb, id, attempt);
    await txnPausePoint("memory-write-again"); // Test-only: held between two runs.
    outcome = await run(replayWriteBody(pristine), { own: refused.own, sendsText, closes: refused.closes });
  }
  return outcome;
}
