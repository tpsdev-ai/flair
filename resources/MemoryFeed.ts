import { normalizeEmptyEmbedding } from "./memory-embedding-value.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Resource, databases } from "harper";
import { allowVerified, resolveAgentAuth } from "./agent-auth.js";
import { subscribeInProcess } from "./table-subscription-policy.js";
import { feedStream, signedFeedSubscriber, type FeedHandle, type FeedStream } from "./feed-delivery.js";
import { computeContentHash, findExistingMemoryByContentHash } from "./memory-feed-lib.js";
import { refuseUnsafeText } from "./content-safety.js";
import { refuseObjectFields } from "./object-body-guard.js";
import { FORBIDDEN, UNAUTH, stampAttribution } from "./record-type-kit.js";
import { guardAuthorityFields, stripAuthorityFields } from "./authority-field-guard.js";
import { assertValidVisibility, assertVisibilityAllowedForDurability, stampCreateVisibility, PRIVATE_VISIBILITY, SHARED_VISIBILITY } from "./memory-visibility.js";
import { assertValidDurability, stampEphemeralExpiry } from "./memory-durability.js";
import { enforceSkillDurability, isSkillWrite, refuseSkillWriteSource, skillScanGate } from "./skill-write.js";
import { buildSkillSuccessorRow, closedSkillPayloadReadable, defaultSkillHooks, grantedSkillClose, resolveSkillHead, runSkillVersionWrite, skillVersionVisibility, prepareSkillBody, validateSkillSnapshots, authorizeSkillOwners, skillWriteConflict } from "./skill-version-write.js";
import { deriveSkillSubjectId } from "./skill-subject.js";
import { noteMemoryUpsert, noteMemoryDelete } from "./bm25-index-service.js";
import { extractPointerInputs } from "./memory-host-source.js";
import { deletePointerRowViaTable } from "./host-pointer-adapter.js";
import { stripUndeclaredMemoryAttributes, stripServerStampedFields } from "./memory-declared-attributes.js";
import { buildProvenance } from "./provenance.js";
import { redactMemoryWrite, redactSkillWrite } from "./memory-redaction.js";
import { REDACTION_RULES, WRITE_RESPONSE_WITHHELD, buildFromAllowlist, feedResponseFields, storageResult, suppliedMemoryFields } from "./memory-write-response.js";
import { applyFederationBookkeeping, applyOriginatorInstanceId, resolveStoredRow } from "./originator-instance.js";
import { resolveReadScope } from "./memory-read-scope.js";
import { reservedSeedFeedWriteDenial, reservedSeedSubjectDenial, writeTargetIds } from "./seed-reservation.js";
import { refuseContentSuffixId, refuseMemoryAttributeAddress, refuseSupersedesAttributeAddress } from "./memory-id-guard.js";
import { WriteBackConflictError, storedRowChangedRefusal, writeBackCommittedRow } from "./write-back.js";
import { refuseChangedRow, repeatChangedWrite, repeatMayWrite, replayWriteBody, uncloneableWriteBodyResponse, type RepeatBasis } from "./changed-row-repeat.js";
import { withOwnedTransaction } from "./request-transaction.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { stripInlinePointerFields } from "./host-source-visibility.js";
import { applyPromotionBinding } from "./promotion-binding.js";
import { markMemoryWriteOutcomeUnknown, memoryLockRefusal, memoryBusyResponse, memoryLockUnavailableResponse, withMemoryWriteLock, withMemoryWriteLockOnce, writeOutcomeUnknownResponse, type MemoryLockOutcome } from "./memory-write-lock.js";
import { wholePathId } from "./path-id.js";

/** The per-id Memory write-lock store (flair#2478). */
function memoryLockStore(): unknown {
  return (databases as any)?.flair?.Memory?.primaryStore;
}

/** How many times a skill feed write re-resolves its live head and acquires the
 *  per-id locks with the new head included (flair#2927). */
const SKILL_HEAD_LOCK_ATTEMPTS = 3;

/** Suppress an absent or mismatched promotion binding on a fed event's row
 *  value (flair#2478 slice 2). Non-object values and events pass through. */
function promotionBoundEvent(event: any): any {
  const value = event?.value;
  if (value == null || typeof value !== "object") return event;
  const bound = applyPromotionBinding(value);
  return bound === value ? event : { ...event, value: bound };
}

export class FeedMemories extends Resource {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  // Self-authorize via the Ed25519 agent verify (the auth reshape removes the
  // gate's admin elevation).
  async allowCreate(): Promise<boolean> {
    return allowVerified((this as any).getContext?.());
  }

  /** A skill version whose rows change before its commit is written again from fresh reads (flair#3524). */
  async post(content: any) {
    const uncloneable = uncloneableWriteBodyResponse(content);
    if (uncloneable) return uncloneable;
    const outcome = await repeatChangedWrite("FeedMemories", String(content?.id ?? (this as any).getId?.() ?? content?.supersedes ?? ""), content, replayWriteBody(content),
      async (body, basis) => ({ kind: "done" as const, value: await this.ingest(body, basis) }));
    return outcome.kind === "done" ? outcome.value : null;
  }

  private async ingest(content: any, basis?: RepeatBasis) {
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);

    // Anonymous HTTP must NOT write.
    if (auth.kind === "anonymous") {
      return UNAUTH();
    }

    // flair#2561: the non-null-valued fields this request supplies, read from
    // the body as sent, before anything is merged into it; the response
    // reports only named primitive fields (feedWriteResponse).
    const supplied = suppliedMemoryFields(content);

    const seedDenial = reservedSeedFeedWriteDenial("Memory", [...writeTargetIds(this, content), content?.supersedes]);
    if (seedDenial) return seedDenial;
    const contentSuffixDenial = refuseContentSuffixId(writeTargetIds(this, content));
    if (contentSuffixDenial) return contentSuffixDenial;
    // flair#3435: the feed's bound/body ids and its `supersedes` reference are
    // checked before either write site persists anything.
    const attributeAddressDenial = refuseMemoryAttributeAddress(writeTargetIds(this, content));
    if (attributeAddressDenial) return attributeAddressDenial;
    const supersedesDenial = refuseSupersedesAttributeAddress([content]);
    if (supersedesDenial) return supersedesDenial;

    // No-forge attribution: use the kit's stampAttribution to stamp agentId
    // from the authenticated principal, never from the body.
    //
    // Mode choice: stamp-strict (reject 403 on mismatch) over stamp-default
    // (silent overwrite). This endpoint is the ingestion path — callers are MCP
    // clients and agent-side tool calls. The defect this fix addresses was
    // trusting a body-supplied identity; the correction is to always stamp from
    // the authenticated principal.
    //
    // Deciding point (adjudicated on PR #1071): a silent overwrite means a
    // buggy client never learns it is buggy — it keeps sending the wrong
    // agentId and keeps getting 200. A strict rejection surfaces the mismatch
    // so the caller can fix it. The concern about breaking callers that
    // harmlessly echo agentId back was checked: a full search of the repo and
    // workspace for FeedMemories and /FeedMemories returns only the resource
    // definition and its own tests — no SDK wrappers, no CLI commands, no
    // internal callers construct requests with a body-supplied agentId. A
    // caller echoing the correct agentId (matching the principal) passes
    // through stamp-strict unchanged; a caller echoing a wrong one is exactly
    // the bug this slice exists to prevent.
    const attr = stampAttribution(auth, content, 'agentId', 'stamp-strict', 'forbidden: cannot attribute a feed memory to another agent');
    if (attr.denied) return attr.denied;

    // The feed writes the raw table without the embedding-space latch, so a
    // body may not supply the embedding stamp. flair#2465: nor
    // `embeddedContentHash`; a Feed skill successor may only retain the stored
    // row's value (prepareSkillBody).
    if (content?.embedding !== undefined || content?.embeddingModel !== undefined || content?.embeddedContentHash !== undefined) {
      return Response.json({
        error: "feed_embedding_not_writable",
        message: "a feed write may not set embedding, embeddingModel or embeddedContentHash; omit these fields",
      }, { status: 400 });
    }

    // Guard against body-supplied id targeting another agent's record.
    const resolvedExisting = await resolveStoredRow(this, "Memory", content, () => null, {});
    if (resolvedExisting.denial) return resolvedExisting.denial;
    const existingRecord = resolvedExisting.row;
    if (!repeatMayWrite(basis, existingRecord)) return storedRowChangedRefusal("Memory");
    const urlTargetId = (this as any).getId?.();
    if (content && typeof content === "object" && content.id == null &&
      (typeof urlTargetId === "string" || typeof urlTargetId === "number")) {
      content.id = urlTargetId;
    }
    // An omitted visibility keeps the stored row's private/shared value: copied
    // here for the checks below, and taken again for the write itself from the
    // row the write-back reads inside its transaction. `requestedVisibility` is
    // read before this copy so it stays what the body named.
    const visibilityOmitted = content?.visibility === undefined || content?.visibility === null;
    const requestedVisibility = content?.visibility;
    if (content?.id) {
      if (existingRecord && existingRecord.agentId !== content.agentId) {
        return FORBIDDEN("forbidden: cannot write a feed memory owned by another agent");
      }
      // Preserve stored visibility on updates before applying write policy
      // (the same rule as Memory.put; only the two writable values).
      if (
        existingRecord &&
        (content.visibility === undefined || content.visibility === null) &&
        (existingRecord.visibility === PRIVATE_VISIBILITY || existingRecord.visibility === SHARED_VISIBILITY)
      ) {
        content.visibility = existingRecord.visibility;
      }
    }

    // What the caller sent: a skill write continues with a copy filled from the version it closes.
    const sent = content;
    const preparedSkill = await prepareSkillBody(content, existingRecord, auth, basis?.closes);
    if (preparedSkill instanceof Response) return preparedSkill;
    content = preparedSkill.content;
    // A skill write can take fields from the version it closes: whether the caller may close that one comes first.
    const denied = isSkillWrite(content) ? await authorizeSkillOwners(ctx, auth, [preparedSkill.predecessor], {}) : null;
    if (denied) return denied;
    const nested = refuseObjectFields({ content: content.content });
    if (nested) return nested;
    // An ordinary feed write stores its text as a string: that string is redacted and checked.
    if (!isSkillWrite(content) && content.content != null) content.content = String(content.content);
    let redactedValues = redactMemoryWrite(content).count;
    // Duplicate top-level metadata keys are refused; otherwise redact name/description and tags.
    redactedValues += redactSkillWrite(content);
    const agentId = content.agentId;
    const body = String(content?.content ?? "");
    if (!agentId || !body) {
      return new Response(JSON.stringify({ error: "agentId and content are required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // The content check of a Memory POST. The skill writer checks a skill version as it is stored.
    const unsafe = isSkillWrite(content) ? null : refuseUnsafeText(content);
    if (unsafe) return unsafe;

    // ── flair#1542: skill-tagged writes are gated (SkillScan + forced durability) ──
    // This endpoint writes via the RAW table object below — NOT Memory.post()/
    // put() — so a caller could spread tags:["skill"] + trigger into the raw
    // put and land an unscanned, 30-day-reapable (durability=standard) skill.
    // Run the SAME gate Memory.post() runs, BEFORE the durability default is
    // computed so a forced "persistent" flows into the tier rule below.
    {
      const skillScanDenial = skillScanGate(content);
      if (skillScanDenial) return skillScanDenial;
      const skillSourceDenial = refuseSkillWriteSource(content);
      if (skillSourceDenial) return skillSourceDenial;
      const skillDurabilityDenial = enforceSkillDurability(content);
      if (skillDurabilityDenial) return skillDurabilityDenial;
    }

    // ── Write-side durability/visibility validation (#1009/#1238/#1257) ─────
    // This endpoint writes via the RAW table object below — NOT the exported
    // Memory resource — so it inherits NONE of Memory.post()/put()'s write
    // guards (Sherlock's #1261 review: ephemeral+shared, and any invalid
    // visibility or durability, landed through POST /FeedMemories untouched).
    // The three guards are applied here in the same order as Memory.post().
    //
    // Placed BEFORE the content-hash dedup early-return, deliberately: a
    // refused combination must refuse deterministically, not return 200 with
    // the existing record whenever a duplicate happens to exist.
    //
    // The effective durability for the tier rule is the one the record below
    // actually stamps — `content.durability ?? "standard"`. A raw table put
    // REPLACES the row, so even an update-in-place that omits durability
    // produces a "standard" row regardless of what it replaces; the stored
    // row's tier is decided entirely by this payload.
    const durability = content.durability ?? "standard";
    {
      const durabilityError = assertValidDurability(content.durability);
      if (durabilityError) {
        return new Response(JSON.stringify({ error: "invalid_durability", message: durabilityError }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const visibilityError = assertValidVisibility(content.visibility);
      if (visibilityError) {
        return new Response(JSON.stringify({ error: "invalid_visibility", message: visibilityError }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const tierError = assertVisibilityAllowedForDurability(durability, content.visibility);
      if (tierError) {
        return new Response(JSON.stringify({ error: "invalid_visibility_for_durability", message: tierError }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // ── Authority-field guard (#1524 leftover) ────────────────────────────
    // Same raw-table bypass as the durability/visibility block above:
    // guardAuthorityFields sits on Memory.put/patch/post, not the raw
    // handle. A verified agent could POST {promotionStatus:"approved"}
    // here and land a forged verdict. Refuse a body that sets or changes
    // a stamp, then unconditionally strip before the raw put so even
    // stamps the guard would restore onto an omitted-field update cannot
    // ride a feed write (feed ingest is not a promotion-stamp path).
    {
      const authorityDenial = await guardAuthorityFields(() => existingRecord, sent, "Memory");
      if (authorityDenial) return authorityDenial;
    }

    if (isSkillWrite(content)) {
      const now = new Date().toISOString();
      const addressed = existingRecord;
      const predecessor = preparedSkill.predecessor;
      const successorId = addressed
        ? `${agentId}-${randomUUID()}`
        : String(content.id ?? `${agentId}-${Date.now()}-${randomUUID()}`);
      // flair#3435: the computed successor id is the string this branch writes;
      // an array body id (["x.meta"]) passes the per-field predicate as an
      // array, so both id reservations apply to the successor id here.
      const successorIdDenial = refuseContentSuffixId([successorId]) ?? refuseMemoryAttributeAddress([successorId]);
      if (successorIdDenial) return successorIdDenial;
      const subjectId = deriveSkillSubjectId({ newPhysicalId: successorId, storedHead: addressed, predecessor });
      const seedLineageDenial = reservedSeedSubjectDenial("Memory", [subjectId], ctx, auth);
      if (seedLineageDenial) return seedLineageDenial;
      const addressedId = addressed ? String(addressed.id) : predecessor ? String(predecessor.id) : null;
      const captured: { row: Record<string, any> | null; closed: Record<string, any> | null } = { row: null, closed: null };
      // flair#2927: a skill-tagged feed write writes Memory rows too — the
      // successor, the row it addresses and the row it closes — so it takes
      // the same per-id Memory write lock (and marker check) as the ordinary
      // write-back below. Locking the successor id as well keeps one rule
      // for the branch: every Memory row this write writes is held.
      // The live head is resolved before the acquisition and its id joins the
      // lock set, because it is the row the write closes when the addressed id
      // is absent. The addressed row and the predecessor are pre-lock reads
      // too; validateSkillSnapshots makes both fresh under the locks. Under the
      // locks the head is resolved again; a head that is not one of the held
      // ids releases and retries with the new head. The write is refused
      // skill_head_moved only if the resolved head stays outside the held set
      // through the final attempt.
      // One acquisition per attempt, taken before the version writer's
      // instruction lock.
      const baseLockIds = [successorId, addressedId, predecessor ? String(predecessor.id) : null]
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const HEAD_MOVED = Symbol("skill-head-moved");
      let locked: MemoryLockOutcome<{ response: Response } | typeof HEAD_MOVED> | undefined;
      let preLockDenial: Response | null = null;
      for (let attempt = 0; attempt < SKILL_HEAD_LOCK_ATTEMPTS; attempt++) {
        const preHead = await resolveSkillHead(subjectId, addressedId, {});
        const resolvedPause = txnPausePoint("skill-head-resolved");
        if (resolvedPause) await resolvedPause;
        // flair#2927: a head or predecessor this request does not own is
        // authorized before any lock or marker is checked on it, so a caller
        // without a write grant gets the ownership refusal whether that row is
        // free, held or marked; the plan re-checks authority under the locks.
        const preDenied = await authorizeSkillOwners(ctx, auth, [preHead, predecessor], {});
        if (preDenied) {
          preLockDenial = preDenied;
          break;
        }
        const attemptIds = preHead && !baseLockIds.includes(String(preHead.id))
          ? [...baseLockIds, String(preHead.id)]
          : [...baseLockIds];
        const heldIds = new Set(attemptIds);
        locked = await withMemoryWriteLock(memoryLockStore(), attemptIds, async () => {
          const attemptedWriteIds = new Set<string>();
          let headMoved = false;
          const outcome = await runSkillVersionWrite({
            ctx,
            subjectId,
            agentId,
            heldMemoryIds: attemptIds,
            head: (shared) => resolveSkillHead(subjectId, addressedId, shared),
            closes: basis?.closes,
            plan: async (head, shared) => {
              if (head && !heldIds.has(String(head.id))) {
                headMoved = true;
                return skillWriteConflict("skill_head_moved");
              }
              const stale = await validateSkillSnapshots(addressed, predecessor, content.id ?? null, shared);
              if (stale) return stale;
              const denied = await authorizeSkillOwners(ctx, auth, [addressed, predecessor, head ?? content], shared);
              if (denied) return denied;
              if ((addressed || predecessor) && !head) return skillWriteConflict("skill_head_missing");
              if (predecessor && (!addressed || content.supersedes !== addressed.supersedes) && head?.id !== predecessor.id) return skillWriteConflict("skill_predecessor_stale");
              if (addressed && head?.id !== addressed.id) return skillWriteConflict("skill_target_stale");
              const successor = buildSkillSuccessorRow({
                auth,
                base: { ...content, agentId: head?.agentId ?? agentId }, predecessorRow: head, successorId, subjectId,
                supersedes: head ? String(head.id) : null, now, requestedVisibility,
              });
              successor.provenance = buildProvenance(auth, successor.createdAt, content);
              stripAuthorityFields(successor, "Memory");
              await applyOriginatorInstanceId(successor, head);
              applyFederationBookkeeping(successor, head);
              captured.row = successor;
              captured.closed = head;
              const value = typeof successor.content === "string" ? successor.content : null;
              const visibility = skillVersionVisibility(successor);
              if (!head) return { kind: "create", predecessor: null, successor, closePatch: {}, value, visibility, grantedClose: null };
              // flair#2511: a grant-authorized cross-agent close of `head` stands on the "write" grant
              // authorizeSkillOwners read above; the writer re-checks it after the
              // close is staged.
              return { kind: "update", predecessor: head, successor, closePatch: { skillSubjectId: subjectId, validTo: now, updatedAt: now }, value, visibility, grantedClose: grantedSkillClose(head, ctx, auth) };
            },
            hooks: {
              ...defaultSkillHooks,
              createSuccessor: (successor, shared) => {
                attemptedWriteIds.add(String(successor.id));
                return defaultSkillHooks.createSuccessor!(successor, shared);
              },
              closePredecessor: (predecessor, patch, shared) => {
                attemptedWriteIds.add(String(predecessor.id));
                return defaultSkillHooks.closePredecessor!(predecessor, patch, shared);
              },
              authorizeClose: (row, shared) => authorizeSkillOwners(ctx, auth, [row], shared),
              pointer: async (shared) => {
                if (captured.closed) await deletePointerRowViaTable(String(captured.closed.id), shared);
                return null;
              },
            },
          }).catch((err) => ({ ok: false as const, response: refuseChangedRow(err, addressed, false) }));
          if (!outcome.ok) {
            if (headMoved) return HEAD_MOVED;
            // flair#2927: record the attempted ids outcome-unknown when storage
            // withheld the write result, when the skill writer could not confirm
            // its undo (`skill_update_compensation_failed`), or when the refusal
            // body has no readable error code.
            const code = await responseErrorCode(outcome.response);
            if (code === null || code === WRITE_RESPONSE_WITHHELD || code === "skill_update_compensation_failed") {
              for (const id of attemptedWriteIds) markMemoryWriteOutcomeUnknown(id);
            }
            return { response: outcome.response };
          }
          const written = captured.row;
          if (captured.closed) noteMemoryDelete(String(captured.closed.id));
          if (written) noteMemoryUpsert(written);
          return { response: feedWriteResponse(written ?? { id: successorId, written: true, durability: "persistent" }, redactedValues, supplied) };
        }, { phase: "feed-skill-ingest" });
        if (locked.kind !== "done" || locked.value !== HEAD_MOVED) break;
      }
      if (preLockDenial) return preLockDenial;
      if (!locked) return memoryLockUnavailableResponse();
      if (locked.kind !== "done") return memoryLockRefusal(locked, agentId)!;
      if (locked.value === HEAD_MOVED) return skillWriteConflict("skill_head_moved");
      return locked.value.response;
    }

    // flair#3435: Harper stores a non-string body id (an array such as
    // ["x.meta"]) under its string form, and the writeTargetIds checks above
    // saw the raw value. Both id reservations apply to the key this create
    // persists, as the skill branch applies them to `successorId`.
    if (content?.id != null) {
      const persistedId = [String(content.id)];
      const persistedIdDenial = refuseContentSuffixId(persistedId) ?? refuseMemoryAttributeAddress(persistedId);
      if (persistedIdDenial) return persistedIdDenial;
    }

    const now = new Date().toISOString();
    const contentHash = computeContentHash(agentId, body);

    const existing = await findExistingMemoryByContentHash((databases as any).flair.Memory.search(), agentId, contentHash);
    if (existing) {
      if (existing.durability === "ephemeral" && existing.expiresAt == null) {
        const repaired = await repairDeduplicatedExpiry(ctx, existing);
        return repaired instanceof Response ? repaired : feedWriteResponse(repaired, redactedValues, supplied);
      }
      return feedWriteResponse(existing, redactedValues, supplied);
    }

    const record = {
      ...content,
      id: content.id ?? `${agentId}-${Date.now()}-${randomUUID()}`,
      agentId,
      content: body,
      contentHash,
      durability,
      createdAt: content.createdAt ?? now,
      updatedAt: content.updatedAt ?? now,
      archived: content.archived ?? false,
    };

    // The ephemeral stamp gives an ephemeral record with no visibility its
    // private value. An ordinary (non-skill) feed create that names no
    // visibility stores the durability-keyed default, as Memory.post does; a
    // skill-tagged feed create takes the skill branch above, whose successor
    // stores the body's private/shared value, else its predecessor's valid
    // (private or shared) stored visibility, else the durability-keyed default.
    // A non-skill feed update that names no
    // visibility keeps a stored private or shared value, stores private when
    // durability is ephemeral and none is stored, and otherwise leaves an
    // absent stored value absent.
    if (record.durability === "ephemeral" && (record.visibility === undefined || record.visibility === null)) {
      record.visibility = PRIVATE_VISIBILITY;
    }

    // flair#1940 A1' item 1: the feed ingest is a Memory writer too. Drop any
    // pointer inputs (hostSource/hostSourceScope/hostSourceVisibility) and every
    // undeclared attribute here. These paths discard the supplied pointer input
    // and create no pointer row; an existing pointer row stays bound to the
    // updated Memory.
    extractPointerInputs(record);
    stripUndeclaredMemoryAttributes(record);
    stripAuthorityFields(record, "Memory");
    // A1-iv items 1/3: the feed ingest is a Memory writer too — strip a
    // caller-supplied server-stamped field (instanceToken, provenance), then
    // PRESERVE the existing row's incarnation token, else generate one.
    stripServerStampedFields(record);
    // flair#2478 slice 3b: the ordinary (non-skill) write-back runs under the
    // id's per-id Memory write lock, so its read, decision and commit sit on one
    // committed basis. The feed write is a foreground client write: a held key
    // waits its budget and can answer `503 memory_busy`; a marked id answers
    // `503 write_outcome_unknown` at once; a store with no lock answers
    // `503 memory_lock_unavailable`. The write-back confirms its committed row
    // as before; when storage withholds the write result (flair#2857), or its
    // read-back of that row fails or does not show the write (409
    // `feed_write_unconfirmed`), it records the id outcome-unknown before the
    // lock is released (flair#2806). An omitted id is generated; a
    // caller-supplied id can contend.
    const locked = await withMemoryWriteLock(
      memoryLockStore(),
      [String(record.id)],
      async (): Promise<{ response: Response } | { written: Record<string, any> }> => {
        let refusal: Response | undefined;
        let outcome: Awaited<ReturnType<typeof writeBackCommittedRow>>;
        const table = (databases as any).flair.Memory;
        try {
          outcome = await writeBackCommittedRow(
            {
              get: (id, shared) => table.get(id, shared),
              put: async (row, shared) => {
                normalizeEmptyEmbedding(row);
                const result = storageResult(await table.put(row, shared));
                if (result instanceof Response) {
                  // flair#2857: storage withheld this write's result (a Response
                  // instead of the row), so whether the row holds the write is
                  // unconfirmed. Record the id's outcome-unknown marker inside
                  // its lock, as the failed or mismatching read-back below does.
                  markMemoryWriteOutcomeUnknown(record.id);
                  refusal = result;
                }
              },
            },
            record.id,
            async (priorById: any) => {
              if (priorById && priorById.agentId !== agentId) {
                refusal = FORBIDDEN("forbidden: cannot write a feed memory owned by another agent");
                return { skip: true };
              }
              const written: Record<string, any> = { ...record };
              if (visibilityOmitted) {
                const stored = priorById?.visibility;
                if (stored === PRIVATE_VISIBILITY || stored === SHARED_VISIBILITY) written.visibility = stored;
                else if (priorById == null) stampCreateVisibility(written, priorById);
                else if (durability === "ephemeral") written.visibility = PRIVATE_VISIBILITY;
                else delete written.visibility;
                const tierError = assertVisibilityAllowedForDurability(durability, written.visibility);
                if (tierError) {
                  refusal = Response.json({ error: "invalid_visibility_for_durability", message: tierError }, { status: 400 });
                  return { skip: true };
                }
              }
              written.instanceToken = priorById?.instanceToken ?? randomUUID();
              // Feed ingest writes the INCOMING authored record as a full row (a
              // semantic re-authoring on POST /FeedMemories): the stored row is
              // REPLACED, not patched, and provenance is re-stamped from the resolved
              // (trusted) identity and ONE server clock read (inside buildProvenance)
              // rather than carrying the stored blob forward — a legacy row whose
              // `verified.timestamp` came from a client `createdAt` must not keep
              // presenting that value after a new write (flair#1960 r2). The feed
              // body's own `createdAt` is recorded only as the CLAIM
              // `provenance.claimed.createdAt`, never as a verified timestamp. The
              // values this re-authoring derives from the stored row (the incarnation
              // token, an omitted visibility, a carried expiry, the originator-instance and
              // federation bookkeeping) are carried across; it never writes back a
              // stale echo of the content it read, and it is a foreground client
              // write, so the field-only rule for background stamps (flair#2470) does
              // not apply to it.
              written.provenance = buildProvenance(auth, written.createdAt, content);
              // flair#1965 r2: this raw table write REPLACES the row, bypassing the
              // Memory resource's write methods, so the create/update rule is
              // applied here explicitly: a CREATE (no stored row) stamps this
              // instance's own id and ignores any body value; an UPDATE keeps the
              // STORED value (a body value neither replaces nor clears it). The
              // receiver-side federation bookkeeping (`_originatorInstanceId` et al.)
              // is likewise unsettable from a body — it stands as stored, or is
              // dropped on a create. See resources/originator-instance.ts.
              await applyOriginatorInstanceId(written, priorById);
              applyFederationBookkeeping(written, priorById);
              const expiryError = stampEphemeralExpiry(written, priorById);
              if (expiryError) {
                refusal = Response.json({ error: "invalid_expiry", message: expiryError }, { status: 400 });
                return { skip: true };
              }
              return { idempotent: false, commitMarkerField: "writeBackWriteId", write: written };
            },
            {
              ctx, label: "MemoryFeed.ingest",
              pausePre: () => txnPausePoint("feed-ingest-pre"),
              pausePoint: () => txnPausePoint("feed-ingest"),
              pauseAfterStage: () => txnPausePoint("feed-ingest-staged"),
              pauseBeforeCommit: () => txnPausePoint("feed-ingest-commit"),
              // Test-only: after the commit, before the read-back.
              pauseBeforeVerify: () => txnPausePoint("feed-ingest-verify"),
              expectedRow: existingRecord,
            },
          );
        } catch (err) {
          if (refusal) return { response: refusal };
          if (err instanceof WriteBackConflictError) {
            if (err.outcome === "conflict") return { response: feedTargetChanged(record.id) };
            // flair#2806: the commit resolved and the read-back does not show the
            // write, so the row may hold it. Record the id's outcome-unknown
            // marker here, inside the id's lock, as the owner PUT and PATCH do
            // (writeOutcomeUnknownFor), so a later write to the id answers
            // 503 write_outcome_unknown until restart.
            markMemoryWriteOutcomeUnknown(record.id);
            return {
              response: Response.json({
                error: "feed_write_unconfirmed", outcome: err.outcome, message: err.message,
              }, { status: 409 }),
            };
          }
          throw err;
        }
        if (refusal) return { response: refusal };
        if ("skip" in outcome) return { response: feedTargetChanged(record.id) };
        if (!("write" in outcome)) throw new Error("MemoryFeed.ingest: expected a full-record write plan");
        // Test-only: the write committed and the lock is still held.
        const committed = txnPausePoint("feed-ingest-committed");
        if (committed) await committed;
        return { written: outcome.write };
      },
      { phase: "feed-ingest" },
    );
    if (locked.kind === "busy") return memoryBusyResponse(agentId);
    if (locked.kind === "unknown") return writeOutcomeUnknownResponse();
    if (locked.kind === "unavailable") return memoryLockUnavailableResponse();
    if ("response" in locked.value) return locked.value.response;
    const written = locked.value.written;
    // flair#1357 — raw-table write: hook it explicitly (see bm25-index-service).
    noteMemoryUpsert(written);
    return feedWriteResponse(written, redactedValues, supplied);
  }

  // Subscription admission: verified agents, admins and trusted internal
  // calls; anonymous HTTP is refused (the same gate as FeedSouls). Admission is
  // decided here, by the caller's resolved identity, not by which Harper user
  // the request carries. What a subscriber then RECEIVES is decided per record
  // in connect() below.
  async allowRead(): Promise<boolean> {
    return allowVerified((this as any).getContext?.());
  }

  /**
   * A non-admin subscriber receives a Memory event only when
   * `resolveReadScope(agentId).isAllowed(record)` allows the record the event
   * is decided from: the predicate Memory.get()/search() use (the reader's own
   * records at any visibility, plus every other agent's non-private records).
   * Admin agents and trusted internal calls are unfiltered, as before. The
   * request for a scoped subscription is built here from an allowlist of the
   * caller's options (see SUBSCRIPTION_OPTIONS: the record id, descendants,
   * and replay), and the server's `rowFilter` is set last; no caller-supplied
   * filter, `rawEvents`, `select` or unknown option reaches it.
   *
   * Two layers decide what a non-admin subscriber receives:
   *
   * 1. Harper's synchronous `SubscriptionRequest.rowFilter`, set to the
   *    predicate. In Harper 5.2.8 the filter is evaluated on the
   *    full stored row for the rows replayed when the subscription opens, for
   *    every live change (an update is re-read from the primary store and
   *    delivered as a full-row `put`) and for reload re-deliveries; a history
   *    replay (`startTime`, `previousCount`) is evaluated on each earlier
   *    version of the row as it was stored. An event with no stored row (a delete tombstone, a published message,
   *    a raw event) is withheld from a filtered subscriber. This layer holds
   *    only where the host Harper honours `rowFilter`.
   *
   * 2. The loop below (see readableRowEvent()), which does not rely on
   *    `rowFilter`. It delivers only a `put` or `invalidate` event whose value
   *    is an object; every other event is withheld. When that object carries a
   *    string `agentId` and a defined `visibility`, the predicate decides from
   *    those two fields of the event. Otherwise the stored row is re-read by
   *    the event id and the predicate decides from the stored row; the event is
   *    withheld when it has no id, when the re-read throws, or when the re-read
   *    returns anything other than an object with a string `agentId`. When the
   *    subscription asked for `startTime` or `previousCount`, every event also
   *    needs the record's current stored row, re-read by id, to be readable
   *    (see storedRowReadable()).
   *
   * Before each event is delivered, a subscriber admitted through a
   * TPS-Ed25519 signature is checked again, and a refusal ends the stream
   * (feedStream() and checkFeedSubscriber() in resources/feed-delivery.ts).
   */
  connect(target: any, incomingMessages: any): FeedStream<any> {
    const context = (this as any).getContext?.();
    const loadAsInstance = (this.constructor as any).loadAsInstance;
    return feedStream(context, (feed) => memoryFeedEvents(feed, context, loadAsInstance, target, incomingMessages));
  }
}

/** FeedMemories.connect()'s events, each one allowed by its record checks, before the delivery check. */
async function* memoryFeedEvents(feed: FeedHandle, context: any, loadAsInstance: unknown, target: any, incomingMessages: any) {
  const auth = await resolveAgentAuth(context);
  if (auth.kind === "anonymous") {
    // allowRead() refuses anonymous HTTP before connect() runs; this is the
    // in-process backstop.
    throw Object.assign(new Error("authentication required"), { statusCode: 401 });
  }
  feed.bind(signedFeedSubscriber(context, auth));

  if (auth.kind === "internal" || auth.isAdmin) {
    const subscription = feed.track(await subscribeInProcess((databases as any).flair.Memory, target));

    if (!incomingMessages) {
      return;
    }

    for await (const event of subscription) {
      yield promotionBoundEvent(event);
    }
    return;
  }

  const scope = await resolveReadScope(auth.agentId);
  // The caller's subscription request is connect()'s second argument in
  // instance mode and its first when loadAsInstance is false, the same choice
  // Harper's own Resource.connect() makes.
  const callerRequest = loadAsInstance === false ? target : incomingMessages;
  const request = scopedSubscriptionRequest(callerRequest, (record: any) => scope.isAllowed(record));
  const subscription = feed.track(await subscribeInProcess((databases as any).flair.Memory, request));
  const readStored = (id: any) => (databases as any).flair.Memory.get(id);
  const replaysHistory = request.startTime !== undefined || request.previousCount !== undefined;
  for await (const event of subscription) {
    if (!(await readableRowEvent(event, auth.agentId, scope.isAllowed, readStored))) continue;
    if (replaysHistory && !(await storedRowReadable(event?.id, auth.agentId, scope.isAllowed, readStored))) continue;
    yield promotionBoundEvent(event);
  }
}

/**
 * The options a non-admin caller's subscription request may carry into the
 * table subscription, each with the type it must have. These are the options
 * Harper's `Table.subscribe` reads to choose WHICH record ids it follows and
 * WHAT it replays before live events: `id` (one record), `isCollection` and
 * `onlyChildren` (a record's descendants), and `startTime`, `previousCount`
 * and `omitCurrent` (the replay). None of them widens what the read predicate
 * allows. Every other property is dropped, including any filter, `rowFilter`,
 * `eventFilter`, `select`, `rawEvents`, `listener` and any unknown option.
 */
const SUBSCRIPTION_OPTIONS: Readonly<Record<string, (value: unknown) => boolean>> = Object.freeze({
  id: (value: unknown) =>
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((part) => part === null || typeof part === "string" || typeof part === "number")),
  isCollection: (value: unknown) => typeof value === "boolean",
  onlyChildren: (value: unknown) => typeof value === "boolean",
  startTime: (value: unknown) => typeof value === "number" && Number.isFinite(value),
  previousCount: (value: unknown) => typeof value === "number" && Number.isFinite(value),
  omitCurrent: (value: unknown) => typeof value === "boolean",
});

/**
 * Build the scoped subscription request: the allowlisted options the caller
 * supplied with the expected type, then the server-owned `rowFilter`, set last.
 */
function scopedSubscriptionRequest(callerRequest: any, rowFilter: (record: any) => boolean): any {
  const request: any = {};
  if (callerRequest != null && typeof callerRequest === "object") {
    for (const [option, hasExpectedType] of Object.entries(SUBSCRIPTION_OPTIONS)) {
      const value = callerRequest[option];
      if (value !== undefined && hasExpectedType(value)) request[option] = value;
    }
  }
  request.rowFilter = rowFilter;
  return request;
}

/**
 * The scoped memory feed's second layer: may this event reach the reader?
 *
 * - Only a `put` or `invalidate` event whose value is an object is a
 *   candidate; every other event (a delete, a message, a `put` without an
 *   object value) is withheld.
 * - The read predicate reads `agentId` and `visibility`. If the event's value
 *   carries a string `agentId` and a defined `visibility`, the predicate
 *   decides from those two fields.
 * - Otherwise (a partial value, or a row stored without a `visibility` field)
 *   the stored row is re-read by the event id, and the predicate decides from
 *   the stored row. The event is withheld when it has no id, when the re-read
 *   throws, or when the re-read returns anything other than an object with a
 *   string `agentId`.
 *
 * The event itself is what is delivered; the stored row is only the input to
 * the decision.
 */
async function readableRowEvent(
  event: any,
  readerId: string,
  isAllowed: (record: any) => boolean,
  readStored: (id: any) => Promise<any> | any,
): Promise<boolean> {
  if (!event || (event.type !== "put" && event.type !== "invalidate")) return false;
  const row = event.value;
  if (row == null || typeof row !== "object") return false;
  if (typeof row.agentId === "string" && row.visibility !== undefined) {
    if (!isAllowed(row)) return false;
  } else if (!(await storedRowReadable(event.id, readerId, isAllowed, readStored))) {
    return false;
  }
  return closedSkillPayloadReadable(row, readerId);
}

/**
 * Re-read the stored row by id and apply the read predicate to it. An absent
 * id, a read that throws, or a result that is not an object with a string
 * `agentId` returns false.
 *
 * Also used for every event of a subscription that asked for `startTime` or
 * `previousCount`: Harper then replays earlier versions of a record, and each
 * version carries its own `agentId` and `visibility`. Such an event reaches a
 * non-admin subscriber only when the record's current stored row is readable
 * too, so a record that is private or deleted now is not replayed from its
 * earlier versions.
 */
async function storedRowReadable(
  id: any,
  readerId: string,
  isAllowed: (record: any) => boolean,
  readStored: (id: any) => Promise<any> | any,
): Promise<boolean> {
  if (id == null) return false;
  let stored: any;
  try {
    stored = await readStored(id);
  } catch {
    return false;
  }
  if (stored == null || typeof stored !== "object" || typeof stored.agentId !== "string") return false;
  if (!isAllowed(stored)) return false;
  return closedSkillPayloadReadable(stored, readerId);
}

/** The named error for a dedup expiry repair whose matched row changed during the request (flair#2358). */
export const FEED_DEDUP_TARGET_CHANGED_ERROR = "feed_dedup_target_changed";

/** Attempts of the dedup expiry repair before it gives up on a row that keeps changing. */
const FEED_DEDUP_REPAIR_ATTEMPTS = 3;

export const FEED_TARGET_CHANGED_ERROR = "feed_target_changed";

function feedTargetChanged(id: string): Response {
  return Response.json({
    error: FEED_TARGET_CHANGED_ERROR,
    outcome: "conflict",
    message: `the stored row ${JSON.stringify(id)} this write targets changed during the request; write not applied; retry the write`,
  }, { status: 409 });
}

function feedDedupTargetChanged(id: string): Response {
  return Response.json({
    error: FEED_DEDUP_TARGET_CHANGED_ERROR,
    message: `the stored row ${JSON.stringify(id)} this write matched changed during the request; retry the write`,
  }, { status: 409 });
}

/** The row is still the dedup match: the same id, owner and content hash. */
function isDedupMatch(row: any, match: any): boolean {
  return row != null && typeof row === "object" && String(row.id) === String(match.id) &&
    row.agentId === match.agentId && row.contentHash === match.contentHash;
}

/** The `error` code of a refused write's JSON body, or null (never a pass:
 *  the caller treats an unreadable body as an unknown outcome). */
async function responseErrorCode(response: Response): Promise<string | null> {
  try {
    const body = await response.clone().json();
    return typeof (body as any)?.error === "string" ? (body as any).error : null;
  } catch {
    return null;
  }
}

function feedWriteResponse(result: any, redactedValues: number, supplied: ReadonlySet<string>): any {
  const response = feedResponseFields(result, supplied);
  if (response instanceof Response || redactedValues <= 0) return response;
  const redaction = buildFromAllowlist({ redactedValues }, REDACTION_RULES);
  return redaction instanceof Response ? redaction : Object.assign(response, redaction);
}

/**
 * flair#2358: stamp the tier expiry (stampEphemeralExpiry) on the ephemeral
 * row the content-hash dedup matched by agentId + contentHash. The match's id
 * is refused first when it is a reserved seed id or ends in `.content`. In a
 * transaction this call owns, the row is re-read; unless its id, agentId and
 * contentHash equal the match's, the request is refused (409
 * FEED_DEDUP_TARGET_CHANGED_ERROR). A matching row that is no longer
 * ephemeral, or already has an expiry, is returned from that read. Otherwise a
 * committed read must equal the transaction's read before the write, else the
 * repair starts over (FEED_DEDUP_REPAIR_ATTEMPTS attempts, then the 409). A
 * change committed after that read and before the commit follows Harper's
 * timestamp order. A storage result that withholds the update's result records
 * the id outcome-unknown and returns that result (500 write_response_withheld)
 * (flair#2857). After the commit, an owned read that shows the match with the
 * written expiry returns that row; a read that does not show it is refused
 * (409 FEED_DEDUP_TARGET_CHANGED_ERROR), and a read that fails rethrows, so the
 * request answers 500. Returned rows carry no inline pointer fields
 * (stripInlinePointerFields).
 */
async function repairDeduplicatedExpiry(ctx: unknown, match: any): Promise<any> {
  const id = String(match.id);
  const idDenial = reservedSeedFeedWriteDenial("Memory", [id]) ?? refuseContentSuffixId([id]);
  if (idDenial) return idDenial;
  // flair#2478 slice 3b: the repair is an automatic writer. It takes the id's
  // per-id Memory write lock once and without waiting; a held id, an
  // outcome-unknown marker or a store with no lock skips the repair and
  // reports it, and returns the matched, unrepaired row with its inline
  // pointer fields removed, from which the caller builds the normal
  // allowlisted feed response. A later feed write repairs it only if the row
  // still matches and still lacks an expiry.
  const locked = await withMemoryWriteLockOnce(
    memoryLockStore(),
    [id],
    () => repairDeduplicatedExpiryLocked(ctx, match, id),
    { phase: "feed-dedup-repair" },
  );
  if (locked.kind === "done") return locked.value;
  console.warn("[MemoryFeed] dedup expiry repair skipped: %s (id %s)", locked.kind, id);
  return stripInlinePointerFields(match);
}

async function repairDeduplicatedExpiryLocked(ctx: unknown, match: any, id: string): Promise<any> {
  for (let attempt = 1; attempt <= FEED_DEDUP_REPAIR_ATTEMPTS; attempt++) {
    const outcome: { kind: "withheld"; response: Response } | { kind: "changed" } | { kind: "retry" } | { kind: "current"; row: any } | { kind: "written"; row: any } =
      await withOwnedTransaction(ctx, async (c) => {
        const stored = await (databases as any).flair.Memory.get(id, c);
        if (!isDedupMatch(stored, match)) return { kind: "changed" as const };
        if (stored.durability !== "ephemeral" || stored.expiresAt != null) return { kind: "current" as const, row: stored };
        // Test-only: inert unless the fault-injection env opt-in is set and armed.
        const pause = txnPausePoint("feed-dedup-repair");
        if (pause) await pause;
        // The committed row, in an explicit fresh context (not this transaction's snapshot).
        const committed = await (databases as any).flair.Memory.get(id, {});
        if (!isDeepStrictEqual(committed, stored)) return { kind: "retry" as const };
        // Test-only: the last confirmation passed and the transaction has not
        // committed yet.
        const commitPoint = txnPausePoint("feed-dedup-repair-commit");
        if (commitPoint) await commitPoint;
        const row: any = { ...stored };
        // A stored null is "no expiry": drop it so the shared rule stamps a fresh
        // tier TTL rather than refusing the null as malformed.
        delete row.expiresAt;
        const error = stampEphemeralExpiry(row);
        if (error) throw new Error(`flair: deduplicated ephemeral row ${id} could not be repaired (${error})`);
        // Only `expiresAt`: an incremental update, never a
        // full-row put of the row read above (flair#2470).
        const result = storageResult(await (databases as any).flair.Memory.update(id, { expiresAt: row.expiresAt }, c));
        if (result instanceof Response) {
          // flair#2857: storage withheld the update's result (a Response instead
          // of the row), so whether the row holds the expiry is unconfirmed.
          // Record the id's outcome-unknown marker inside its lock, as the
          // confirmation branches below do.
          markMemoryWriteOutcomeUnknown(id);
          return { kind: "withheld" as const, response: result };
        }
        // Test-only: the update is staged and the lock is still held.
        const staged = txnPausePoint("feed-dedup-repair-staged");
        if (staged) await staged;
        return { kind: "written" as const, row };
      });
    if (outcome.kind === "withheld") return outcome.response;
    if (outcome.kind === "retry") continue;
    if (outcome.kind === "changed") return feedDedupTargetChanged(id);
    if (outcome.kind === "current") return stripInlinePointerFields(outcome.row);
    // Test-only: the update committed and the lock is still held.
    const committedPoint = txnPausePoint("feed-dedup-repair-committed");
    if (committedPoint) await committedPoint;
    let confirmed: any;
    try {
      confirmed = await withOwnedTransaction(ctx, async (c) => (databases as any).flair.Memory.get(id, c));
    } catch (err) {
      // flair#2806: the update committed and this confirmation read failed, so
      // the row may hold the expiry. Record the id's outcome-unknown marker
      // inside the lock, as the ordinary feed write-back and the owner writes do.
      markMemoryWriteOutcomeUnknown(id);
      throw err;
    }
    if (!isDedupMatch(confirmed, match) || confirmed.expiresAt !== outcome.row.expiresAt) {
      // flair#2806: the update committed and this read does not show it on the
      // matched row. Record the marker inside the lock, as for a failed read.
      markMemoryWriteOutcomeUnknown(id);
      return feedDedupTargetChanged(id);
    }
    return stripInlinePointerFields(confirmed);
  }
  return feedDedupTargetChanged(id);
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(FeedMemories);
