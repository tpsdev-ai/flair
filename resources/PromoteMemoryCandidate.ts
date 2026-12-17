import { Resource, databases } from "harper";
import { randomUUID } from "node:crypto";
import { resolveAgentAuth } from "./agent-auth.js";
import { Memory } from "./Memory.js";
import { MemoryCandidate } from "./MemoryCandidate.js";
import { PromotionStampStaleRowError, stampMemoryPromotion } from "./promotion-stamp.js";
import { isJoinableTransaction, withComposedWriteTransaction } from "./request-transaction.js";
import { derivePromotedTags, derivePromotedVisibility, validateHumanReviewerId, type SourceMemoryFetch } from "../src/rem/promote-policy.js";

const error = (status: number, message: string) => new Response(JSON.stringify({ error: message }), {
  status, headers: { "content-type": "application/json" },
});

/** Human/agent review of a pending candidate. The request names the decision;
 * content, owner, lineage and the resulting verdict come from stored state. */
export class PromoteMemoryCandidate extends Resource {
  async allowCreate() {
    return (await resolveAgentAuth((this as any).getContext?.())).kind !== "anonymous";
  }

  async post(data: any) {
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);
    if (auth.kind === "anonymous") return error(401, "authentication required");
    if (typeof data?.candidateId !== "string" || !data.candidateId) return error(400, "candidateId required");
    if (typeof data.rationale !== "string" || !data.rationale.trim()) return error(400, "rationale required");
    const candidate = await (MemoryCandidate as any).get(data.candidateId, ctx);
    if (!candidate || candidate instanceof Response) return error(404, "candidate not found");
    if (auth.kind === "agent" && !auth.isAdmin && candidate.agentId !== auth.agentId) return error(403, "cannot promote another agent's candidate");
    if (candidate.status !== "pending") return error(409, "candidate is not pending");
    const actorId = auth.kind === "agent" ? auth.agentId : "admin";
    const reviewerId = data.reviewerId ?? actorId;
    if (typeof reviewerId !== "string" || !reviewerId.trim()) return error(400, "reviewerId required");
    if (auth.kind === "agent" && !auth.isAdmin && reviewerId !== actorId) return error(403, "cannot impersonate another reviewer");
    const reviewerError = validateHumanReviewerId(reviewerId);
    if (reviewerError) return error(400, reviewerError);

    const sourceFetches: SourceMemoryFetch[] = [];
    const scopeTag = typeof candidate.scopeTag === "string" && candidate.scopeTag ? candidate.scopeTag : undefined;
    if (!scopeTag) {
      for (const id of Array.isArray(candidate.sourceMemoryIds) ? candidate.sourceMemoryIds : []) {
        try {
          const memory = await (Memory as any).get(String(id), ctx);
          sourceFetches.push(memory && !(memory instanceof Response)
            ? { ok: true, tags: Array.isArray(memory.tags) ? memory.tags : [] } : { ok: false });
        } catch { sourceFetches.push({ ok: false }); }
      }
    }
    const tags = derivePromotedTags(candidate.id, sourceFetches, scopeTag);
    if (!tags.ok) return error(400, tags.reason);
    const visibility = derivePromotedVisibility(candidate);
    const decidedAt = new Date().toISOString();
    const memoryId = `${candidate.agentId}-promoted-${randomUUID()}`;
    // The Memory write and its verdict stamp share one transaction (the
    // request's while it is open): a stamp failure fails this request and the
    // Memory write rolls back with it. Composed, so Memory.put() joins this
    // transaction instead of committing its own (flair#2478), and the stamp's
    // read in the same transaction is what confirms the row was written.
    const written = await withComposedWriteTransaction(ctx, async (shared) => {
      const result = await (Memory as any).put({
        id: memoryId, agentId: candidate.agentId, content: candidate.claim, durability: "persistent",
        ...(visibility ? { visibility } : {}), tags: tags.tags,
        derivedFrom: candidate.sourceMemoryIds ?? [], createdAt: decidedAt,
      }, shared);
      if (result instanceof Response && !result.ok) return result;
      await stampMemoryPromotion(memoryId, reviewerId, decidedAt, undefined, shared);
      return result;
    }).catch((err) => {
      if (!(err instanceof PromotionStampStaleRowError)) throw err;
      if (isJoinableTransaction(ctx)) ctx.transaction.abort();
      return error(409, "promotion_stamp_stale_row");
    });
    if (written instanceof Response && !written.ok) return written;
    await (databases as any).flair.MemoryCandidate.put({
      ...candidate, status: "promoted", target: "memory", reviewerId,
      reviewRationale: data.rationale, decidedAt,
    });
    return { memoryId, candidateId: candidate.id, reviewerId, decidedAt };
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(PromoteMemoryCandidate);
