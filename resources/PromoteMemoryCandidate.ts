import { Resource } from "harper";
import { randomUUID } from "node:crypto";
import { resolveAgentAuth } from "./agent-auth.js";
import { Memory } from "./Memory.js";
import { MemoryCandidate, notPending, storePromotion } from "./MemoryCandidate.js";
import { PromotionStampStaleRowError } from "./promotion-stamp.js";
import { SKILL_TAG } from "./skill-write.js";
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
    if (candidate.status !== "pending") return notPending(candidate);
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
    if (tags.tags.includes(SKILL_TAG)) return error(400, `the candidate's scopeTag "${SKILL_TAG}" would make the memory a skill: nothing was stored`);
    const visibility = derivePromotedVisibility(candidate);
    const decidedAt = new Date().toISOString();
    const memoryId = `${candidate.agentId}-promoted-${randomUUID()}`;
    const refusal = await storePromotion(Memory, ctx, {
      id: memoryId, agentId: candidate.agentId, content: candidate.claim, durability: "persistent",
      ...(visibility ? { visibility } : {}), tags: tags.tags,
      derivedFrom: candidate.sourceMemoryIds ?? [], createdAt: decidedAt,
    }, candidate, { reviewerId, reviewRationale: data.rationale, decidedAt }).catch((err) => {
      if (err instanceof PromotionStampStaleRowError) return error(409, "promotion_stamp_stale_row");
      throw err;
    });
    if (refusal) return refusal;
    return { memoryId, candidateId: candidate.id, reviewerId, decidedAt };
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(PromoteMemoryCandidate);
