/**
 * POST /RestoreSkill — store one archived skill with all its versions, in one transaction (flair#3602).
 *
 * Body: `versions`, the archived Memory rows of the skill; `replace`, whether the archive wins over what is here;
 * `check`, to get the answer without a write; `operatorOwned`, that the archive has no agent for the owner of the skill.
 * resources/restored-skill.ts says which rows are one skill and which of them are written. A stored version keeps its id
 * and closing time. An ordinary write of a skill keeps its own rules.
 *
 * A call that writes adds one version record; the archive holds none.
 */
import { randomUUID } from "node:crypto";
import { Resource, databases } from "harper";
import { MEMORY_AUTHORITY_FIELDS } from "../packages/flair-client/src/authority-fields.js";
import { isOpenLiveRow } from "../src/lib/open-live-row.js";
import { resolveAgentAuth, type AgentAuthVerdict } from "./agent-auth.js";
import { guardAuthorityFields } from "./authority-field-guard.js";
import { noteMemoryUpsert } from "./bm25-index-service.js";
import { refuseUnsafeText } from "./content-safety.js";
import { getEmbedding, getModelId } from "./embeddings-provider.js";
import { noteWriteStamp } from "./embedding-space-guard.js";
import { invalidEntitiesResponse } from "./entity-vocab.js";
import { deletePointerRowViaTable } from "./host-pointer-adapter.js";
import { SKILL_SUBJECT_TYPE, readHead, recordVersion } from "./instruction-version-record.js";
import { stripServerStampedFields, stripUndeclaredMemoryAttributes } from "./memory-declared-attributes.js";
import { embeddedTextHash } from "./memory-embed-hash.js";
import { normalizeEmptyEmbedding } from "./memory-embedding-value.js";
import { refuseContentSuffixId, refuseMemoryAttributeAddress, refuseSupersedesAttributeAddress } from "./memory-id-guard.js";
import { isOperatorSeedPut, redactMemoryWrite, redactSkillWrite } from "./memory-redaction.js";
import { discardSuppliedVector, suppliedVectorFlags } from "./memory-supplied-vector.js";
import { PRIVATE_VISIBILITY, SHARED_VISIBILITY, stampCreateVisibility } from "./memory-visibility.js";
import { memoryLockRefusal, withMemoryWriteLock } from "./memory-write-lock.js";
import { applyFederationBookkeeping, applyOriginatorInstanceId } from "./originator-instance.js";
import { buildProvenance } from "./provenance.js";
import { FORBIDDEN } from "./record-type-kit.js";
import { keepStartTime } from "./request-transaction.js";
import { archivedSkillChain, decideSkill, subjectOf, type SkillPlan } from "./restored-skill.js";
import { skillNameOf } from "./skill-manifest.js";
import { closedSkillPayloadReadable, rowIsSkill, skillVersionVisibility, skillWriteConflict } from "./skill-version-write.js";
import { enforceSkillDurability, refuseSkillWriteSource, skillEmbedText, skillScanGate } from "./skill-write.js";
import { skillWriteSource } from "./skill-write-policy.js";
import { guardStagedWrite, stagedWrites } from "./staged-write-guard.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { CommittedRowChanged, storedRowChangedRefusal, withoutHarperManagedFields } from "./write-back.js";

type Row = Record<string, any>;
const memory = (): any => (databases as any).flair.Memory;
const refusal = (status: number, body: Row): Response => Response.json(body, { status });

/** The version as it is to be stored, or the refusal when it is open and fails a check. `seed`: its text is not redacted, as in the `PUT` of `flair init`. */
async function checked(version: Row, seed: boolean, redacted: string[], flagged: string[], now: number): Promise<Row | Response> {
  const row: Row = { ...version, _safetyFlags: null };
  stripServerStampedFields(row);
  delete row.embeddedContentHash;
  normalizeEmptyEmbedding(row);
  for (const field of MEMORY_AUTHORITY_FIELDS) if (row[field] == null) delete row[field];
  if ((seed ? 0 : redactMemoryWrite(row).count) + redactSkillWrite(row) > 0) redacted.push(row.id);
  const failed = [
    enforceSkillDurability(row), invalidEntitiesResponse(row.entities), refuseUnsafeText(row), skillScanGate(row), refuseSkillWriteSource(row),
  ].filter((denied) => denied !== null);
  // The default for a missing visibility is for an open version only.
  if (row.visibility == null && !isOpenLiveRow(row, now)) row.visibility = "private";
  if (failed.length === 0) return row;
  const reasons: Row[] = await Promise.all(failed.map((denied) => denied.json()));
  if (isOpenLiveRow(row, now)) return refusal(failed[0].status, { ...reasons[0], id: row.id });
  flagged.push(row.id);
  const flags = reasons.flatMap(({ error, flags, violations }) => flags ?? violations?.map((found: Row) => `skill:${found.type}`) ?? [error]);
  return { ...row, visibility: "private", _safetyFlags: [...(row._safetyFlags ?? []), ...flags] };
}

/** What is here now, and what the restore would write over it. */
interface Planned { plan: SkillPlan; stored: Map<string, Row>; sameName: string[] }

async function planned(chain: Row[], versions: Row[], replace: boolean, auth: AgentAuthVerdict, c: any, now: number): Promise<Planned | Response> {
  const subject = subjectOf(chain[0]);
  const stored = new Map<string, Row>();
  for (const id of [...chain.map((version) => version.id), subject]) {
    const row = await memory().get(id, c);
    if (row) stored.set(id, row);
  }
  for await (const row of memory().search({ conditions: [{ attribute: "skillSubjectId", comparator: "equals", value: subject }] }, c)) stored.set(String(row.id), row);
  const restored: Row[] = [];
  for (const version of versions) {
    const row = { ...version };
    const held = stored.get(row.id) ?? null;
    const denied = await guardAuthorityFields(() => held, row, "Memory");
    if (denied) return refusal(denied.status, { ...await denied.json() as Row, id: row.id });
    discardSuppliedVector(row, auth, suppliedVectorFlags(row, held), held);
    restored.push(row);
  }
  const name = isOpenLiveRow(chain.at(-1), now) ? skillNameOf(restored.at(-1)!) : undefined;
  const sameName: string[] = [];
  if (name !== undefined) {
    const conditions = [{ attribute: "agentId", comparator: "equals", value: chain[0].agentId }, { attribute: "tags", comparator: "equals", value: "skill" }];
    for await (const row of memory().search({ conditions }, c)) {
      if (isOpenLiveRow(row, now) && subjectOf(row) !== subject && skillNameOf(row) === name) sameName.push(String(row.id));
    }
  }
  const plan = decideSkill(chain, restored, [...stored.values()], { replace, sameName: sameName.length > 0, now: new Date(now).toISOString() });
  return plan.outcome === "id_taken" ? refusal(409, { error: "skill_id_taken", id: plan.id }) : { plan, stored, sameName };
}

/** The vector of an open version that the archive has without one; nothing if the server cannot compute it. */
async function computedVector(version: Row): Promise<Row> {
  const text = skillEmbedText(version);
  if (!text || version.embedding?.length > 0) return {};
  const embedding = await getEmbedding(text, "document");
  return embedding ? { embedding, embeddingModel: getModelId(), embeddedContentHash: embeddedTextHash(version) ?? null } : {};
}

/** The rows to store: the archived versions, with what the server sets on every row, and the ones that are only closed. */
async function rowsToStore({ plan, stored }: Planned, subject: string, vector: Row, auth: AgentAuthVerdict, now: number): Promise<Row[]> {
  // Not `now`: a sync must not take the row for older than the one that it replaces.
  const updatedAt = new Date().toISOString();
  const rows: Row[] = plan.close.map(({ row, state }) => ({ ...withoutHarperManagedFields(row), ...state, skillSubjectId: subject, updatedAt }));
  for (const version of plan.write) {
    const held = stored.get(version.id) ?? null;
    const row: Row = { ...version, skillSubjectId: subject, archived: version.archived === true, createdAt: version.createdAt ?? updatedAt, updatedAt };
    row.instanceToken = held?.instanceToken ?? randomUUID();
    row.embeddedContentHash = held?.embeddedContentHash ?? null;
    if (isOpenLiveRow(row, now)) Object.assign(row, vector);
    stripUndeclaredMemoryAttributes(row);
    row.provenance = buildProvenance(auth, row.createdAt, row);
    stampCreateVisibility(row, held);
    await applyOriginatorInstanceId(row, held);
    applyFederationBookkeeping(row, held);
    rows.push(row);
  }
  return rows;
}

/** Can another agent read a shared closed version of the skill under this version record? No agent has the empty id. */
const othersReadClosed = (head: Row | null, agentId: string, subject: string, c: any): Promise<boolean> => closedSkillPayloadReadable(
  { id: subject, skillSubjectId: subject, agentId, tags: ["skill"], archived: true, visibility: SHARED_VISIBILITY }, "",
  { headOf: async () => head, memoryGet: (id) => memory().get(id, c) },
);

export class RestoreSkill extends Resource {
  /** Only a Basic administrator: the class that `skillWriteSource` calls `operator`. */
  async allowCreate(): Promise<boolean> {
    const context = (this as any).getContext?.();
    return skillWriteSource(context, await resolveAgentAuth(context)) === "operator";
  }

  async post(data: any): Promise<any> {
    // One time decides for the whole call which versions are open: one that expires meanwhile is as one that expires after it.
    const now = Date.now();
    const ctx = (this as any).getContext?.();
    const auth = await resolveAgentAuth(ctx);
    if (auth.kind !== "agent" || skillWriteSource(ctx, auth) !== "operator") return FORBIDDEN("forbidden: RestoreSkill requires a Basic administrator");

    const wrong = ["replace", "check", "operatorOwned"].find((field) => !["undefined", "boolean"].includes(typeof data?.[field]));
    const read = wrong ? { field: wrong } : archivedSkillChain(memory(), data?.versions, now);
    if (!("chain" in read)) return refusal(400, { error: "invalid_archived_skill", ...read });
    const subject = subjectOf(read.chain[0]);
    // The shipped skill is an operator's (resources/seed-reservation.ts). An operator can have another name than on the
    // instance of the archive, so it goes to the one who has it here, else to the sender. One with the name of an agent
    // cannot be told from that agent, so nothing is written then.
    const shipped = isOperatorSeedPut(ctx, auth, [subject]);
    if (shipped && !data.operatorOwned) return refusal(409, { error: "skill_id_reserved", id: subject });
    const shippedTo = async (c: any): Promise<string | false | Response> => {
      const name: string | false = shipped && ((await memory().get(subject, c))?.agentId || auth.agentId);
      return name && await (databases as any).flair.Agent.get(name, c) ? refusal(409, { error: "skill_id_taken", id: subject }) : name;
    };
    const operator = await shippedTo({});
    if (operator instanceof Response) return operator;
    const chain: Row[] = operator ? read.chain.map((version) => ({ ...version, agentId: operator })) : read.chain;
    const ids: string[] = chain.map((version) => version.id);
    const badId = refuseContentSuffixId(ids) ?? refuseMemoryAttributeAddress(ids) ?? refuseSupersedesAttributeAddress(chain);
    if (badId) return badId;
    const { agentId } = chain[0];
    // An operator can own skills without an Agent row. The caller says whether the owner is one: an agent can be missing
    // here because the restore has not created it yet, or because it was removed.
    const noOwner = async (c: any): Promise<Response | null> =>
      (data.operatorOwned && agentId === (operator || auth.agentId)) || await (databases as any).flair.Agent.get(agentId, c) ? null : refusal(404, { error: "agent_not_found", id: agentId });
    const denied = await noOwner({});
    // `flair restore` checks a skill before it creates the agent, so a check goes on, and answers the 404 with the plan.
    if (denied && data.check !== true) return denied;

    const [redacted, flagged, versions]: [string[], string[], Row[]] = [[], [], []];
    for (const version of chain) {
      const row = await checked(version, shipped && version.id === subject, redacted, flagged, now);
      if (row instanceof Response) return row;
      versions.push(row);
    }
    const answer = ({ plan, sameName }: Planned) => {
      const [written, closed]: string[][] = [plan.write.map((row) => row.id), plan.close.map(({ row }) => row.id)];
      return {
        outcome: plan.outcome, id: plan.id, subjectId: subject, written, closed, sameName,
        redacted: redacted.filter((id) => written.includes(id)), flagged: flagged.filter((id) => [...written, ...closed].includes(id)),
      };
    };
    const before = await planned(chain, versions, data.replace === true, auth, {}, now);
    if (before instanceof Response) return before;
    if (data.check === true) return denied ? refusal(404, { ...await denied.json(), plan: answer(before) }) : Response.json(answer(before));

    const last = versions.at(-1)!;
    const opens = isOpenLiveRow(last, now);
    const vector = opens ? await computedVector(last) : {};
    // Test-only: what is here has been read, and no lock is held yet.
    const pause = txnPausePoint("skill-restore-planned");
    if (pause) await pause;
    const locked = [...new Set([...ids, ...before.stored.keys()])];
    const store = memory().primaryStore;
    const run = await withMemoryWriteLock(store, locked, async () => {
      let final = before;
      let rows: Row[] = [];
      const recorded = await recordVersion(ctx, {
        subjectType: "skill",
        prepare: async (c: any) => {
          // The versions were checked for this owner: if it is another one now, the caller has to ask again.
          const again = await shippedTo(c) !== operator ? skillWriteConflict("skill_head_moved")
            : await noOwner(c) ?? await planned(chain, versions, data.replace === true, auth, c, now);
          keepStartTime(c);
          if (again instanceof Response) return again;
          if ([...again.stored.keys()].some((id) => !locked.includes(id))) return skillWriteConflict("skill_head_moved");
          final = again;
          rows = await rowsToStore(final, subject, vector, auth, now);
          if (rows.length === 0) return null;
          const current = rows.find((row) => row.id === last.id) ?? final.stored.get(last.id)!;
          // If the skill ends closed, a private record hides its versions from other agents. It is private if the last version
          // only expired, or if the skill is known here and they could not read a shared closed version of it; after a purge
          // the old record still tells. Who could read the skill before is looked up when the call writes, not as of `now`.
          const head = await readHead(SKILL_SUBJECT_TYPE, subject, c);
          const here = head !== null || [...final.stored.values()].some(rowIsSkill);
          const onlyExpired = !last.validTo && last.archived !== true;
          const hidden = !opens && (onlyExpired || (here && !await othersReadClosed(head, agentId, subject, c)));
          return {
            subjectType: "skill" as const, subjectId: subject, agentId, key: null,
            kind: !opens ? "delete" as const : head ? "update" as const : "create" as const,
            rowId: last.id, value: opens ? String(current.content) : null, memoryId: opens ? last.id : null,
            visibility: hidden ? PRIVATE_VISIBILITY : skillVersionVisibility(current), expectedVersion: null,
          };
        },
      }, async (c: any) => {
        for (const row of rows) {
          await memory().put(row, c);
          if (!isOpenLiveRow(row, now)) await deletePointerRowViaTable(String(row.id), c);
        }
        for (const row of rows) await guardStagedWrite(stagedWrites(c), store, String(row.id), final.stored.get(String(row.id)) ?? null, Infinity);
      }).catch((err: unknown) => {
        if (err instanceof CommittedRowChanged) return { ok: false as const, response: storedRowChangedRefusal("Memory") };
        throw err;
      });
      if (!recorded.ok) return recorded.response;
      for (const row of rows) {
        noteWriteStamp(row.embeddingModel, final.stored.get(String(row.id)) ?? null);
        noteMemoryUpsert(row);
      }
      return Response.json(answer(final));
    }, { phase: "skill-restore" });
    return run.kind === "done" ? run.value : memoryLockRefusal(run, auth.agentId);
  }
}

import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(RestoreSkill);
