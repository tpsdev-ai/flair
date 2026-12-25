/**
 * skill-tag.ts — which Memory rows are skills. The server's write rules
 * (resources/skill-write.ts, which re-exports both names) and `flair restore`
 * use this one rule. No imports, so both sides can load it.
 */

/** The tag that marks a Memory as a skill. */
export const SKILL_TAG = "skill";

/** Is this write a skill-tagged Memory? */
export function isSkillWrite(content: any): boolean {
  return Array.isArray(content?.tags) && content.tags.includes(SKILL_TAG);
}
