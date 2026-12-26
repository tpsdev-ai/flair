/**
 * What `POST /RestoreSkill` (resources/RestoreSkill.ts) accepts as one archived skill, and what it then writes (flair#3602).
 * Only the rules: the caller reads the stored rows and does the writing.
 */
import { isOpenLiveRow } from "../src/lib/open-live-row.js";
import { RESTORE_PRESERVED_FIELDS, differingFields } from "../src/lib/preserved-fields.js";
import { utcIsoMillis } from "./memory-durability.js";
import { assertValidVisibility } from "./memory-visibility.js";
import { isSkillWrite, skillMetadataHasDuplicateKey } from "./skill-write.js";
import { checkFieldTypes } from "./write-field-types.js";

type Row = Record<string, any>;

/** When and how a version was closed. */
const CLOSING = ["validTo", "archived", "archivedAt", "archivedBy"];
/** What the server derives or changes itself, without a new version. */
const BOOKKEEPING = ["usageCount", "lastReflected", "embedding", "embeddingModel", "contentHash"];
/** Names the listed fields, so that one which the archived version does not have is compared too. */
const ABSENT: Row = Object.fromEntries(RESTORE_PRESERVED_FIELDS.Memory.map((field) => [field, null]));

/** The id that all versions of a skill share: the first version has it as its own id, or supersedes the row with that id. */
export const subjectOf = (row: Row): string => row.skillSubjectId || String(row.id);

/** The first field of one archived version that cannot be restored, or null. */
function versionProblem(table: unknown, version: Row, now: number): string | null {
  try { checkFieldTypes(table, version); } catch (err: any) {
    if (err?.code !== "ValidationError") throw err;
    return err.detail[0].path;
  }
  if (typeof version.content !== "string") return "content";
  if (!isSkillWrite(version)) return "tags";
  if (!version.agentId) return "agentId";
  if (assertValidVisibility(version.visibility)) return "visibility";
  if (skillMetadataHasDuplicateKey(version.metadata)) return "metadata";
  if (version.expiresAt != null && Number.isNaN(utcIsoMillis(version.expiresAt))) return "expiresAt";
  // The end must not be later than now.
  if (version.validTo != null && !(utcIsoMillis(version.validTo) <= now)) return "validTo";
  return null;
}

/**
 * The versions of one archived skill, the current one last, or the field (and the id) that keeps them from being one.
 * They have one agent and one subject. Each except the first supersedes one of them, and at most one is open.
 */
export function archivedSkillChain(table: unknown, versions: unknown, now: number): { chain: Row[] } | { id?: string; field: string } {
  if (!Array.isArray(versions) || versions.length === 0) return { field: "versions" };
  const ids = new Set<string>();
  for (const version of versions) {
    const id = version?.id;
    if (typeof id !== "string" || id === "") return { field: "id" };
    if (ids.has(id)) return { id, field: "id" };
    ids.add(id);
    const field = versionProblem(table, version, now);
    if (field) return { id, field };
    if (version.agentId !== versions[0].agentId) return { id, field: "agentId" };
    if (subjectOf(version) !== subjectOf(versions[0])) return { id, field: "skillSubjectId" };
  }
  const first = versions.find((version) => !ids.has(version.supersedes));
  // It can supersede a row that is not in the list: an ordinary memory with which the skill began, whose id is then the
  // subject, or a version from before the subject was stored; its own id is then the subject.
  if (![first?.id, first?.supersedes].includes(subjectOf(versions[0]))) return { id: (first ?? versions[0]).id, field: "supersedes" };
  const chain = [first];
  // By id, so that the order of the list does not decide between two versions that supersede the same one.
  const byId = [...versions].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const version of chain) chain.push(...byId.filter((next) => next.supersedes === version.id));
  const left = versions.find((version) => !chain.includes(version));
  if (left) return { id: left.id, field: "supersedes" };
  const open = chain.filter((version) => isOpenLiveRow(version, now));
  if (open.length > 1) return { id: open[0].id, field: "validTo" };
  // With none open, the one with the latest `validTo` is the current one. One without a `validTo` counts as closed last if
  // no other follows it, else as closed first.
  const closedAt = ({ id, validTo }: Row) => validTo ? Date.parse(validTo) : versions.some(({ supersedes }) => supersedes === id) ? -Infinity : Infinity;
  const current = open[0] ?? chain.reduce((last, version) => closedAt(version) >= closedAt(last) ? version : last);
  return { chain: [...chain.filter((version) => version !== current), current] };
}

export interface SkillPlan {
  outcome: "stored" | "updated" | "removed" | "unchanged" | "differs_here" | "same_name_here" | "newer_here" | "removed_here" | "id_taken";
  /** Versions to store in full. */
  write: Row[];
  /** Stored rows of which only these fields change. */
  close: { row: Row; state: Row }[];
  /** The row that led to `id_taken`, `differs_here` or `newer_here`; for `removed_here` the current version of the archive. */
  id?: string;
}

/** The compared fields in which the stored row is not as the version. The server sets a missing `visibility` and `createdAt` itself. */
const differing = (version: Row, row: Row): string[] =>
  differingFields("Memory", { ...ABSENT, ...version, archived: version.archived === true }, { ...row, archived: row.archived === true })
    .filter((field) => version[field] != null || (field !== "visibility" && field !== "createdAt"));

/** Do these fields leave the stored row the same version? One that the archive has closed can have been stored as private (RestoreSkill.ts). */
const sameVersion = (fields: string[], closed: boolean): boolean =>
  fields.every((field) => CLOSING.includes(field) || BOOKKEEPING.includes(field) || (field === "visibility" && closed));

/** What closing a stored row as archived changes on it. A version that is to be stored as private becomes private here too. */
function closingState(version: Row): Row {
  const state = { validTo: version.validTo ?? null, archived: version.archived === true, archivedAt: version.archivedAt ?? null, archivedBy: version.archivedBy ?? null };
  return version.visibility === "private" ? { ...state, visibility: "private", _safetyFlags: version._safetyFlags } : state;
}

/**
 * What to write. `archived` is the chain from `archivedSkillChain`, `restored` the same versions as they would be stored, `stored`
 * the rows here under one of the ids, under the subject id, or with that subject. Without `replace` this instance wins:
 * only missing versions are added, and only versions that are open here are closed (`closingState`). `sameName`: another open
 * skill of the agent has the name of the archived one.
 */
export function decideSkill(
  archived: Row[], restored: Row[], stored: Row[], { replace, sameName, now }: { replace: boolean; sameName: boolean; now: string },
): SkillPlan {
  const nothing = (outcome: SkillPlan["outcome"], id?: string): SkillPlan => ({ outcome, write: [], close: [], id });
  const isOpen = (row: Row): boolean => isOpenLiveRow(row, Date.parse(now));
  const first = archived.find((version) => !archived.some(({ id }) => id === version.supersedes))!;
  // The agent's ordinary memory that the first version superseded has the subject too. It stays as it is. A skill gets the
  // agent of the memory that it supersedes, so one of another agent is not that memory.
  const rows = stored.filter((row) => isSkillWrite(row) || row.id !== first.supersedes || row.agentId !== first.agentId);
  const taken = rows.find((row) => !isSkillWrite(row) || row.agentId !== first.agentId || subjectOf(row) !== subjectOf(first));
  if (taken) return nothing("id_taken", String(taken.id));

  const here = new Map(rows.map((row) => [String(row.id), row]));
  const open = rows.filter(isOpen);
  const newer = open.filter((row) => !archived.some((version) => version.id === String(row.id)));
  const write: Row[] = [];
  const close: SkillPlan["close"] = newer.map((row) => ({ row, state: { validTo: now } }));
  for (const [i, version] of restored.entries()) {
    const row = here.get(version.id);
    const fields = row ? differing(version, row) : [];
    const closed = !isOpen(version);
    if (!row || (replace && fields.length > 0)) write.push(version);
    // As archived, or as an earlier restore stored it.
    else if (!sameVersion(fields, closed) && !sameVersion(differing(archived[i], row), closed)) return nothing("differs_here", version.id);
    else if (closed && isOpen(row)) close.push({ row, state: closingState(version) });
  }
  const current = archived.at(-1)!;
  const opens = isOpen(current);
  const currentHere = here.get(current.id);
  const removedHere = !replace && opens && (currentHere ? !isOpen(currentHere) : rows.length > 0 && open.length === 0);
  if (!removedHere && write.length + close.length === 0) return nothing("unchanged");
  if (sameName) return nothing("same_name_here");
  if (!replace && newer.length > 0) return nothing("newer_here", String(newer[0].id));
  if (removedHere) return nothing("removed_here", current.id);
  return { outcome: rows.length === 0 ? "stored" : open.length > 0 && !opens ? "removed" : "updated", write, close };
}
