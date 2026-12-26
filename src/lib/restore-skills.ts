/**
 * restore-skills.ts — the archived skills of `flair restore` (flair#3602).
 * The versions of one skill go to `POST /RestoreSkill` together, and the
 * server decides what is written. Here is which rows they are, and how restore
 * names them and each outcome.
 */
import { isOpenLiveRow } from "./open-live-row.js";
import { parseSkillMetadata } from "./skill-assignment-preflight.js";
import { isSkillWrite } from "./skill-tag.js";

type Row = Record<string, any>;

/** The plan's line for each outcome that the server answers; `waits` is restore's own. */
export const SKILL_LINES: Readonly<Record<string, string>> = {
  stored: "Skills to store",
  updated: "Skills to write as archived",
  waits: "Skills to write once another archived skill has given up their name here",
  removed: "Skills that this restore removes",
  unchanged: "Skills with nothing to write",
  newer_here: "Skills not written, since another version is current here",
  removed_here: "Skills not written, since their current version is closed or missing here; --replace brings it back",
  differs_here: "Skills not written, since a version is different here",
  same_name_here: "Skills not written, since the agent has another open skill of the same name here",
};

export interface ArchivedSkill {
  /** The name, if there is one, and the id that the versions share. */
  id: string;
  /** The id that the versions share. */
  subject: string;
  agentId: string;
  versions: Row[];
  /** The name of the open version. */
  openName?: string;
  /** The last answer that restore accepted, from the plan or the write; `{}` before the first. The check after the write is counted separately. */
  answer: Row;
  /** A key of {@link SKILL_LINES}, or "" before the first answer. */
  outcome: string;
  /** What failed. */
  problem?: string;
}

/** The id that the versions of a skill share. */
export const skillSubject = (row: Row): string => String(row.skillSubjectId || row.id);

/** The archived skills, and the other memories. */
export function splitSkills(rows: readonly Row[]): { skills: ArchivedSkill[]; memories: Row[] } {
  const subjects = new Map<string, Row[]>();
  const memories: Row[] = [];
  for (const row of rows) {
    if (!isSkillWrite(row)) memories.push(row);
    else subjects.set(skillSubject(row), [...(subjects.get(skillSubject(row)) ?? []), row]);
  }
  const nameOf = (row?: Row): string | undefined => {
    const name = parseSkillMetadata(row?.metadata).name;
    return typeof name === "string" && name !== "" ? name : undefined;
  };
  const skills = [...subjects].map(([subject, versions]) => {
    const openName = nameOf(versions.find((row) => isOpenLiveRow(row)));
    const name = openName ?? versions.map(nameOf).find((found) => found !== undefined);
    return { id: name === undefined || name === subject ? subject : `${name} [${subject}]`, subject, agentId: String(versions[0].agentId), versions, openName, answer: {}, outcome: "" };
  });
  return { skills, memories };
}
