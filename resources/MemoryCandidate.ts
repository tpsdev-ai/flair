import { databases } from "harper";
import { resolveAgentAuth } from "./agent-auth.js";
import { guardOwnerFieldImmutable } from "./owner-field-guard.js";
import { guardAuthorityFields } from "./authority-field-guard.js";
import { deleteOwnedRow } from "./owner-delete-recheck.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { isForbiddenOwnerFieldChange, isForbiddenOwnerMutation, ownerMutationRefusal } from "./record-owner-guard.js";
import { writeOutcomeUnknownResponse } from "./memory-write-lock.js";
import { bodyMustBeObject } from "./object-body-guard.js";
import { CommittedRowChanged, sameFullStoredRow, storedRowChangedRefusal, writeBackCommittedRow, WriteBackConflictError } from "./write-back.js";
import { noteStoredMemories } from "./bm25-index-service.js";
import { stampMemoryPromotion } from "./promotion-stamp.js";
import { withComposedWriteTransaction, withOwnedTransaction } from "./request-transaction.js";
import { guardStagedWrite, stagedWrites } from "./staged-write-guard.js";
import {
  makeAuthGate,
  makeReadScope,
  makeScopedSearch,
  makeByIdReadGate,
  resolveAuthGate,
  stampAttribution,
  FORBIDDEN,
  NOT_FOUND,
  UNAUTH,
} from "./record-type-kit.js";
import { RECORD_TYPES } from "./record-types.js";
import { wholePathId } from "./path-id.js";

// Parameterized from RECORD_TYPES.MemoryCandidate (record-types slice 2,
// flair#520) rather than a hand-typed "owner-only" literal — the registry is
// the single source of truth this class draws its read-scope mode from.
// Exported solely so test/unit/record-types-registry.test.ts's drift
// tripwire can introspect the composed resolver's tagged `.mode`/
// `.ownerField` against RECORD_TYPES.MemoryCandidate — not for any other
// runtime consumer.
export const memoryCandidateReadScope = makeReadScope(RECORD_TYPES.MemoryCandidate.readScope, RECORD_TYPES.MemoryCandidate.ownerField);
const memoryCandidateScopedSearch = makeScopedSearch(memoryCandidateReadScope);
const memoryCandidateByIdReadGate = makeByIdReadGate(memoryCandidateReadScope);
// See makeAuthGate's doc (record-type-kit.ts): must be wired as a genuine
// prototype method below, never a class-field assignment.
const memoryCandidateAuthGate = makeAuthGate();

/** 409: the stored candidate is no longer pending. The sentence names its decision. */
export function notPending({ id, status, target, reviewerId, decidedAt }: any): Response {
  const decision = [status, status === "promoted" && target && `to ${target}`, reviewerId && `by ${reviewerId}`, decidedAt && `at ${decidedAt}`];
  const error = `candidate is not pending: ${decision.filter(Boolean).join(" ")}`;
  return new Response(JSON.stringify({ error, code: "candidate_not_pending", id }), { status: 409, headers: { "content-type": "application/json" } });
}

/**
 * Store the row of a PUT ("write") or the fields of a PATCH ("update"). The
 * checks run on the row that the commit replaces (flair#3597): for a non-admin
 * agent that it owns the row and that the content does not change the owner, then
 * for every caller that the row is still pending. When another write changes that
 * row before the commit, they run again on the new one, in at most three
 * attempts; after the third the answer is 409 `stored_row_changed`. When the
 * stored row does not show the write right after its commit, the answer is 503
 * `write_outcome_unknown` and the write, which can be stored, is not repeated.
 * Refusals are thrown: Harper counts an element of a list PUT that returns one as
 * stored. Each element has a transaction of its own. `ctx.user` is the user that
 * Harper's audit log names.
 */
async function storeWhilePending(self: any, content: any, verb: "write" | "update"): Promise<void> {
  const ctx = self.getContext?.();
  const id = self.getId();
  if (Array.isArray(content)) throw bodyMustBeObject();
  const auth = await resolveAgentAuth(ctx);
  if (auth.kind === "anonymous") throw UNAUTH();
  const nonAdmin = auth.kind === "agent" && !auth.isAdmin ? auth.agentId : undefined;
  try {
    await writeBackCommittedRow((databases as any).flair.MemoryCandidate, id, async (row) => {
      if (nonAdmin !== undefined && isForbiddenOwnerMutation(row, "agentId", nonAdmin)) throw ownerMutationRefusal("MemoryCandidate");
      if (nonAdmin !== undefined && isForbiddenOwnerFieldChange(row, content, "agentId", nonAdmin)) throw FORBIDDEN("forbidden: the owner of a record cannot be changed");
      if (!row && verb === "update") throw NOT_FOUND();
      if (row && row.status !== "pending") throw notPending(row);
      const values = { ...content, id };
      const denial = await guardAuthorityFields(() => row, values, "MemoryCandidate");
      if (denial) throw denial;
      return verb === "write" ? { idempotent: true, write: values } : { idempotent: true, update: values };
    }, { ctx: { user: ctx?.user }, label: "MemoryCandidate", refuseChangedAtCommit: true, onUnconfirmed: () => { throw writeOutcomeUnknownResponse(); } });
  } catch (err) {
    throw err instanceof WriteBackConflictError ? storedRowChangedRefusal("MemoryCandidate") : err;
  }
}

/**
 * Store a promotion (flair#3639): `memory`, its stamp, and the decision on
 * `candidate`, the pending row that the caller read, in one transaction that this
 * call owns. The decision is an update of its own fields, stored only while the
 * candidate is still that row, checked at the commit too. Otherwise the answer is
 * 409: `candidate_not_pending` when the candidate has a decision by then and the
 * same owner, else `stored_row_changed`. A refusal stores nothing of the
 * promotion. After a refusal or an error the search index reads the memory's row
 * again. The candidate gets the memory's id and the incarnation token that
 * `Memory.put` sets on `memory`. Without a MemoryClass only the decision is
 * written; the caller has confirmed the memory's stamp before.
 */
export async function storePromotion(
  MemoryClass: any, ctx: any, memory: any, candidate: any,
  decision: { reviewerId: string; reviewRationale: string; decidedAt: string },
): Promise<Response | undefined> {
  const table = (databases as any).flair.MemoryCandidate;
  try {
    await withOwnedTransaction(ctx, (own) => withComposedWriteTransaction(own, async (shared) => {
      const row = await table.get(candidate.id, shared);
      if (!sameFullStoredRow(row, candidate)) throw new CommittedRowChanged();
      if (MemoryClass) {
        const written = await MemoryClass.put(memory, shared);
        if (written instanceof Response && !written.ok) throw written;
        await stampMemoryPromotion(memory.id, decision.reviewerId, decision.decidedAt, undefined, shared);
      }
      await table.update(candidate.id, {
        ...decision, status: "promoted", target: "memory", promotedRowId: memory.id, promotedRowInstanceToken: memory.instanceToken,
      }, shared);
      await guardStagedWrite(stagedWrites(shared), table.primaryStore, candidate.id, row, Infinity);
    }));
  } catch (err) {
    await noteStoredMemories([memory.id]);
    if (err instanceof Response) return err;
    if (!(err instanceof CommittedRowChanged)) throw err;
    const now = await table.get(candidate.id, {});
    return now?.agentId === candidate.agentId && now.status !== "pending" ? notPending(now) : storedRowChangedRefusal("MemoryCandidate");
  }
}

/**
 * MemoryCandidate resource — closes flair#849.
 *
 * The schema (schemas/memory.graphql) declared `@table` for this type with
 * no `@export` and no resource file at all, so it had NO REST surface —
 * `flair rem candidates`/`promote`/`reject` (src/cli.ts) all 404'd on every
 * call, a clean-room dogfood blocker. Adding bare `@export` would have
 * reopened the exact P0 leak the memory-soul-read-gate family fix closed for
 * every other agent-facing table: Harper's `Resource` default is
 * `allowRead/allowCreate/allowUpdate/allowDelete(user) { return
 * user?.role.permission.super_user }` (test/unit/resource-allow-decision.test.ts
 * enforces every exported resource makes an explicit allow-decision instead
 * of falling through to that default), so an unguarded `@export` is reachable
 * by `authorizeLocal`'s forged loopback super_user and, once the global gate
 * stops rejecting a genuinely anonymous remote caller, by that caller too.
 *
 * Read: identity-gated (allowRead — verified agents, admins, and trusted
 * internal calls pass; anonymous HTTP denied) AND per-agent scoped
 * ("owner-only" — see RECORD_TYPES.MemoryCandidate's doc comment for why: a
 * candidate is an unreviewed draft distillation, not yet promoted, and must
 * not be org-readable). Same "owner-only" composition Relationship.ts uses,
 * parameterized from the registry — this is NOT MemoryGrant.ts's bespoke
 * owner-OR-grantee model (MemoryCandidate has no second-party field).
 *
 * Write: post()/put()/delete() all self-enforce inline (no allowCreate/
 * allowUpdate/allowDelete wrapper — same deliberate omission Memory.ts's
 * allowRead() doc explains: adding an unverified allow* gate on top of
 * self-enforcing methods risks regressing owner writes). Non-admin agents
 * may create/modify only their OWN candidates (`agentId` no-forge
 * attribution, "validate-truthy" — present+mismatched agentId is rejected,
 * absent passes through, matching Memory.post()/put()'s exact idiom for the
 * same single-owner-field shape) and may delete only their own candidates
 * (mirrors MemoryGrant.ts's delete() ownership check). Internal calls (the
 * FLAIR-NIGHTLY-REM staging writer — resources/MemoryReflect.ts's
 * `databases.flair.MemoryCandidate.put(row)` — and resources/health.ts's
 * pending-count read) and admin agents pass the ownership checks of every
 * method unfiltered, exactly like every other table this pattern covers. The
 * promoted-row identity (`promotedRowId`, `promotedRowInstanceToken`,
 * flair#2645) is server-written: a REST POST, PUT or PATCH that changes it is
 * refused for every caller, admin included.
 */
export class MemoryCandidate extends (databases as any).flair.MemoryCandidate {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  /**
   * Self-authorize now that the global gate is non-rejecting (memory-soul-
   * read-gate family fix — same pattern as Memory.ts/Relationship.ts/
   * WorkspaceState.ts/OrgEvent.ts/Soul.ts/MemoryGrant.ts). Harper routes
   * `GET /MemoryCandidate/<id>` to get() and the collection describe
   * (`GET /MemoryCandidate`) outside search(), so both must be gated here,
   * not just search(). Per-record owner scoping happens in get() below; the
   * collection scope is still in search().
   */
  allowRead() { return memoryCandidateAuthGate.call(this); }

  /**
   * Override get() to scope by-id reads the same way search() scopes
   * collection reads. Never distinguishes "doesn't exist" from "exists but
   * not yours" — both return 404, never 403, so a denied caller can't use
   * get() to enumerate other agents' candidate ids (same discipline
   * makeByIdReadGate documents, and MemoryGrant.ts's get() hand-rolls
   * identically). `flair rem promote --to soul`/`flair rem reject`
   * (src/commands/rem.ts) fetch a candidate by id before their write — this is
   * their read path.
   */
  async get(target?: any) {
    // Collection / query reads arrive as a RequestTarget with
    // `isCollection === true`, and are governed by search() (same owner
    // scoping). Only a genuine by-id get is ownership-checked below.
    if (!target || (typeof target === "object" && target.isCollection)) {
      return this.search(target);
    }
    return memoryCandidateByIdReadGate.call(this, target, (t: any) => super.get(t));
  }

  /**
   * Scope collection reads to the caller's own candidates. Agent-facing
   * collection reads (`GET /MemoryCandidate`) reach this handler — the agentId
   * condition is wrapped as the OUTERMOST `and` block (Relationship.ts's same
   * "Security Critical" discipline) so a caller-supplied `operator: "or"` in
   * the query cannot boolean-inject past the owner scope.
   */
  async search(query?: any) {
    const ctx = (this as any).getContext?.();

    const gate = await resolveAuthGate(ctx, UNAUTH());
    if (gate.kind === "denied") return gate.response;
    if (gate.kind === "unfiltered") return super.search(query);

    // Non-admin agent: scope to own candidates only.
    return memoryCandidateScopedSearch(gate.agentId, query, (q: any) => super.search(q));
  }

  /**
   * No shipped CLI path calls POST today (the FLAIR-NIGHTLY-REM staging
   * writer uses an internal `.put()`, not `.post()` — see MemoryReflect.ts).
   * Guarded anyway, on the same "don't leave any exported verb unguarded"
   * discipline the rest of this file follows: anonymous denied; a non-admin
   * agent may only stage a candidate attributed to itself.
   */
  async post(content: any) {
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);
    if (auth.kind === "anonymous") return UNAUTH();

    // flair#2645: the promoted-row identity is server-written.
    const authorityDenial = await guardAuthorityFields(() => undefined, content, "MemoryCandidate");
    if (authorityDenial) return authorityDenial;

    const attr = stampAttribution(auth, content, RECORD_TYPES.MemoryCandidate.ownerField, RECORD_TYPES.MemoryCandidate.attribution.post, "forbidden: cannot stage a memory candidate for another agent");
    if (attr.denied) return attr.denied;

    return super.post(content);
  }

  /**
   * `flair rem promote --to soul`/`flair rem reject` (src/commands/rem.ts) PATCH
   * the fields of their decision; releases up to v0.64.0 PUT the whole row with
   * them. Both verbs store through storeWhilePending. For a non-admin agent,
   * PUT's attribution check rejects a truthy `agentId` different from the
   * caller's and never supplies an omitted one.
   */
  // PATCH routes past put(), so agentId immutability is enforced on both verbs
  // via the one shared delegate.
  async patch(content: any) {
    const denial = await guardOwnerFieldImmutable(this, () => super.get(), content, "agentId");
    if (denial) return denial;
    return storeWhilePending(this, content, "update");
  }

  async put(content: any) {
    const __ownerDenial = await guardOwnerFieldImmutable(this, () => super.get(), content, "agentId");
    if (__ownerDenial) return __ownerDenial;
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);
    if (auth.kind === "anonymous") return UNAUTH();

    const attr = stampAttribution(auth, content, RECORD_TYPES.MemoryCandidate.ownerField, RECORD_TYPES.MemoryCandidate.attribution.put, "forbidden: cannot modify a memory candidate owned by another agent");
    if (attr.denied) return attr.denied;

    return storeWhilePending(this, content, "write");
  }

  /**
   * No shipped CLI path calls DELETE today. Guarded on the same discipline
   * as post() above — mirrors MemoryGrant.ts's delete(): owner-only,
   * admin/internal unfiltered, a genuinely-missing id is a clean no-op
   * super.delete() rather than a FORBIDDEN (no existence oracle).
   */
  async delete(id: any, context?: any) {
    const ctx = (this as any).getContext?.();
    const gate = await resolveAuthGate(ctx, UNAUTH());
    if (gate.kind === "denied") return gate.response;
    if (gate.kind === "unfiltered") return super.delete(id, context);

    const record = await super.get(id);
    if (!record) return super.delete(id, context);
    if (record[RECORD_TYPES.MemoryCandidate.ownerField] !== gate.agentId) {
      return FORBIDDEN("forbidden: cannot delete a memory candidate owned by another agent");
    }
    // flair#2355: a row that is no longer the caller's at the delete's re-read
    // or confirmation read is refused, not deleted
    // (resources/owner-delete-recheck.ts).
    const beforeDelete = txnPausePoint("candidate-delete-pre");
    if (beforeDelete) await beforeDelete;
    const outcome = await deleteOwnedRow(ctx, {
      table: (databases as any).flair.MemoryCandidate,
      tableName: "MemoryCandidate",
      id: typeof id === "string" ? id : record.id,
      ownerField: RECORD_TYPES.MemoryCandidate.ownerField,
      callerId: gate.agentId,
      point: "candidate-delete",
    });
    if (outcome.kind === "refused") return outcome.response;
    if (outcome.kind === "absent") return super.delete(id, context);
    return outcome.result;
  }
}
