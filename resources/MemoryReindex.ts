/**
 * MemoryReindex.ts — One-shot migration: heal Harper secondary indices on Memory.
 *
 * POST /MemoryReindex — admin-only.
 *
 * Body:
 *   { dryRun?: boolean, agentId?: string, batchSize?: number }
 *
 * Behaviour:
 *   Scans the Memory primary store (unfiltered, via the base table class) and
 *   compares per-agent primary counts against per-agent secondary-index counts
 *   (an equals lookup on agentId). Any agent whose secondary count is below
 *   its primary count has unindexed records. Re-PUT every record with the row
 *   built by buildReindexRow (the path Memory.put()'s _reindex branch also
 *   uses): it retains declared and named allowed fields, restores stored
 *   provenance and preserves an existing incarnation token (or generates an
 *   absent one). Other undeclared fields are stripped.
 *   No updatedAt bump, embedding regeneration or safety rescan is performed.
 *
 * Why this exists: Harper's background runIndexing() pass populates secondary
 * indices only on schema changes that add a new indexed attribute. If that
 * pass is interrupted, or if a schema version change doesn't re-register an
 * existing index, older records live in the primary store but never make it
 * into the secondary index. Scoped search() via RequestTarget.conditions —
 * which uses the agentId index — then returns empty for those agents.
 */

import { Resource, databases } from "harper";
import { annotatedCallerIsAdmin, allowAdmin } from "./agent-auth.js";
import { policyDecisionOrAnswer } from "./principal-policy.js";
import { WriteBackConflictError, writeBackCommittedRow, writeBackIdentity } from "./write-back.js";

/** The re-PUT's row was confirmed after its commit, but a later agentId-index
 *  query does not list it. The miss is reported without a cause: another
 *  writer may have changed or removed the row after the confirmation. */
class ReindexIndexUnconfirmed extends Error {
  readonly outcome = "unconfirmed" as const;
  constructor(id: string) {
    super(`MemoryReindex: row ${id} was confirmed after commit but is now absent from the agentId index query (index unconfirmed)`);
    this.name = "ReindexIndexUnconfirmed";
  }
}
import { txnPausePoint } from "./txn-pause-point.js";
import { buildReindexRow } from "./Memory.js";
import { withMemoryWriteLockOnce } from "./memory-write-lock.js";

type AgentDrift = { agentId: string; primary: number; indexed: number; missing: number };

type ReindexStats = {
  scanned: number;
  agentsWithDrift: number;
  totalMissing: number;
  reindexed: number;
  skipped: number;
  errors: number;
  dryRun: boolean;
  agentFilter: string | null;
  drift: AgentDrift[];
  errorSamples: Array<{ id: string; message: string; outcome?: WriteBackConflictError["outcome"] }>;
  skippedSamples: Array<{ id: string; reason: string }>;
};

export class MemoryReindex extends Resource {
  // Admin-only: permit verified ADMIN agents (Basic-admin is super_user and
  // bypasses allow*); non-admin agents denied. Mirrors the handler's admin gate
  // but is the real authorization now that the gate no longer elevates agents.
  async allowCreate(): Promise<boolean> {
    return allowAdmin((this as any).getContext?.());
  }

  async post(data: any) {
    const ctx = (this as any).getContext?.();
    const request = ctx?.request ?? ctx ?? (this as any).request;
    const authAgent: string | undefined = request?.tpsAgent;
    const basicAgent = request?.headers?.get?.("x-tps-agent");
    const isBasicAdmin = basicAgent === "admin";
    const isEd25519Admin = Boolean(authAgent) && request?.tpsAgentIsAdmin === true;

    const callerIsAdmin = isBasicAdmin || (isEd25519Admin && (await policyDecisionOrAnswer(annotatedCallerIsAdmin(request))));
    if (callerIsAdmin instanceof Response) return callerIsAdmin;
    if (callerIsAdmin !== true) {
      return new Response(
        JSON.stringify({ error: "forbidden: admin required" }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }

    const dryRun = data?.dryRun === true;
    const agentFilter: string | null = typeof data?.agentId === "string" ? data.agentId : null;
    const batchSize = Math.max(1, Math.min(Number(data?.batchSize) || 100, 1000));

    const Memory = (databases as any).flair.Memory;
    const stats: ReindexStats = {
      scanned: 0,
      agentsWithDrift: 0,
      totalMissing: 0,
      reindexed: 0,
      skipped: 0,
      errors: 0,
      dryRun,
      agentFilter,
      drift: [],
      errorSamples: [],
      skippedSamples: [],
    };

    // Pass 1: primary-store scan. Count records per agent.
    const primaryByAgent = new Map<string, number>();
    const recordsToReindex: string[] = [];
    const selectedRows = new Map<string, any>();
    for await (const record of Memory.search()) {
      if (agentFilter && record.agentId !== agentFilter) continue;
      if (!record.id || !record.agentId) continue;
      primaryByAgent.set(record.agentId, (primaryByAgent.get(record.agentId) ?? 0) + 1);
      recordsToReindex.push(record.id);
      // Only the identity fields the write-back compares (never the
      // embedding): the full row is re-read inside each owned write.
      selectedRows.set(record.id, writeBackIdentity(record));
    }
    stats.scanned = recordsToReindex.length;

    // Pass 2: for each agent, probe the secondary index via an agentId-only equals
    // lookup. Harper's query planner can't reorder a single condition, so this
    // actually hits Table.indices.agentId. Drift = primary - indexed.
    for (const [agentId, primary] of primaryByAgent) {
      let indexed = 0;
      try {
        for await (const _ of Memory.search({
          conditions: [{ attribute: "agentId", comparator: "equals", value: agentId }],
        })) {
          indexed++;
        }
      } catch (err: any) {
        stats.errors++;
        if (stats.errorSamples.length < 5) {
          stats.errorSamples.push({ id: agentId, message: err?.message ?? String(err) });
        }
        continue;
      }
      const missing = primary - indexed;
      if (missing > 0) {
        stats.agentsWithDrift++;
        stats.totalMissing += missing;
        stats.drift.push({ agentId, primary, indexed, missing });
      }
    }
    stats.drift.sort((a, b) => b.missing - a.missing);

    if (dryRun) {
      return {
        message: `dry run: ${stats.totalMissing} record${stats.totalMissing === 1 ? "" : "s"} missing from agentId index across ${stats.agentsWithDrift} agent${stats.agentsWithDrift === 1 ? "" : "s"}. Reindex will re-PUT all ${stats.scanned} records to heal.`,
        stats,
      };
    }

    // Pass 3: re-PUT every primary-store record through buildReindexRow, retaining
    // declared/named fields and stored provenance, stripping other undeclared
    // fields and generating an absent token. Variants that only re-PUT records
    // that appear missing would miss rows the primary scan sees fine but that
    // Harper's read path can't locate via any index path.
    // Written ids are grouped by the agentId in their write plan; Pass 4
    // confirms them against the index after every write has committed.
    const writtenByAgent = new Map<any, string[]>();
    for (let i = 0; i < recordsToReindex.length; i += batchSize) {
      const chunk = recordsToReindex.slice(i, i + batchSize);
      for (const id of chunk) {
        try {
          let commitPauses = 0;
          // flair#2478 slice 3c: an automatic writer takes the row's per-id
          // Memory write lock once, without waiting. A held id, an unresolved
          // earlier write or a store with no lock writes nothing for the row;
          // the skip is reported in the result rather than dropped.
          const locked = await withMemoryWriteLockOnce(
            (databases as any)?.flair?.Memory?.primaryStore,
            [id],
            () => writeBackCommittedRow(
              Memory,
              id,
              (record: any) => {
                if (!record) return { skip: true };
                // Built by the function Memory.put()'s `_reindex` branch uses,
                // from this transaction's read.
                const built = buildReindexRow({ ...record, _reindex: true }, record);
                if (!("row" in built)) throw new Error(`${built.error}: ${built.message}`);
                return { idempotent: true, write: built.row };
              },
              {
                ctx, label: "MemoryReindex", expectedRow: selectedRows.get(id),
                pausePre: () => txnPausePoint("reindex-put-pre"),
                pausePoint: () => txnPausePoint("reindex-put"),
                pauseAfterStage: () => txnPausePoint("reindex-put-staged"),
                pauseBeforeCommit: () => {
                  switch (commitPauses++) {
                    case 0: return txnPausePoint("reindex-put-commit");
                    case 1: return txnPausePoint("reindex-put-commit-retry");
                    default: return txnPausePoint("reindex-put-commit-retry-retry");
                  }
                },
              },
            ),
            { phase: "reindex-put" },
          );
          if (locked.kind !== "done") {
            stats.skipped++;
            if (stats.skippedSamples.length < 5) {
              stats.skippedSamples.push({ id, reason: locked.kind });
            }
            continue;
          }
          const outcome = locked.value;
          if ("skip" in outcome) { stats.errors++; continue; }
          if (!("write" in outcome)) throw new Error("MemoryReindex: expected a full-row plan");
          const written = writtenByAgent.get(outcome.write.agentId);
          if (written) written.push(id);
          else writtenByAgent.set(outcome.write.agentId, [id]);
        } catch (err: any) {
          stats.errors++;
          if (stats.errorSamples.length < 5) {
            stats.errorSamples.push({ id, message: err?.message ?? String(err), ...(err instanceof WriteBackConflictError || err instanceof ReindexIndexUnconfirmed ? { outcome: err.outcome } : {}) });
          }
        }
      }
    }

    // Pass 4: confirm the written ids against the agentId index. One index
    // scan per agent builds the set of ids the committed index lists; each
    // written id is then checked against that set. The scans run after every
    // write above, so no written row is checked against a pre-write index.
    for (const [agentId, writtenIds] of writtenByAgent) {
      const indexedIds = new Set<string>();
      try {
        for await (const row of Memory.search({
          conditions: [{ attribute: "agentId", comparator: "equals", value: agentId }],
        }, {})) {
          indexedIds.add(String(row.id));
        }
      } catch (err: any) {
        for (const id of writtenIds) {
          stats.errors++;
          if (stats.errorSamples.length < 5) {
            stats.errorSamples.push({ id, message: err?.message ?? String(err) });
          }
        }
        continue;
      }
      for (const id of writtenIds) {
        if (indexedIds.has(id)) {
          stats.reindexed++;
          continue;
        }
        const err = new ReindexIndexUnconfirmed(id);
        stats.errors++;
        if (stats.errorSamples.length < 5) {
          stats.errorSamples.push({ id, message: err.message, outcome: err.outcome });
        }
      }
    }

    return {
      message: `reindex complete: ${stats.reindexed} re-indexed, ${stats.skipped} skipped, ${stats.errors} errors, ${stats.totalMissing} pre-existing index gap${stats.totalMissing === 1 ? "" : "s"}`,
      stats,
    };
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(MemoryReindex);
