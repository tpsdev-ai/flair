/**
 * own-memory-filter.ts — `ownMemoryFilter` of POST /BootstrapMemories (flair#3664).
 *
 * Which of the agent's OWN memories a bootstrap may use, by exact `source` value.
 * It narrows one response and leaves the key's read permissions unchanged.
 * No Harper imports.
 */
import { isPrivateVisibility } from "./memory-visibility.js";

const MAX_SOURCES = 32;
const MAX_SOURCE_LENGTH = 512;

export interface OwnMemoryFilter {
  v: 1;
  /** An own row with a `source` passes when the value equals one of these. */
  sources: string[];
  /** "shared": an own row without a `source` passes when its stored visibility
   *  is nonempty and not private. "none": it does not pass. */
  unlabelled: "none" | "shared";
}

const ACCEPTED_FORM = `the accepted form is {"v":1,"sources":[0 to ${MAX_SOURCES} distinct nonempty strings `
  + `of at most ${MAX_SOURCE_LENGTH} UTF-16 code units],"unlabelled":"none" or "shared"} with no other key`;

function problemWith(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "ownMemoryFilter is not an object";
  const { v, sources, unlabelled, ...others } = raw as Record<string, unknown>;
  if (Object.keys(others).length > 0) return "ownMemoryFilter has an unknown key";
  if (v !== 1) return "ownMemoryFilter.v is not 1";
  if (!Array.isArray(sources)) return "ownMemoryFilter.sources is not an array";
  if (sources.length > MAX_SOURCES) return `ownMemoryFilter.sources has more than ${MAX_SOURCES} entries`;
  if (!sources.every((s) => typeof s === "string" && s.length > 0 && s.length <= MAX_SOURCE_LENGTH)) {
    return `ownMemoryFilter.sources has an entry that is not a string of 1 to ${MAX_SOURCE_LENGTH} UTF-16 code units`;
  }
  if (new Set(sources).size !== sources.length) return "ownMemoryFilter.sources has a duplicate entry";
  if (unlabelled !== "none" && unlabelled !== "shared") return `ownMemoryFilter.unlabelled is not "none" or "shared"`;
  return null;
}

/** The normalized filter of a request value, or the sentence that says why it is refused. */
export function parseOwnMemoryFilter(raw: unknown): { filter: OwnMemoryFilter } | { error: string } {
  const problem = problemWith(raw);
  if (problem) return { error: `${problem}; ${ACCEPTED_FORM}.` };
  const { sources, unlabelled } = raw as OwnMemoryFilter;
  return { filter: { v: 1, sources: [...sources], unlabelled } };
}

/**
 * Whether a Memory row passes the filter. Another agent's row always does; a row
 * whose `agentId` is not a string never does. The select that read the row must
 * name `agentId`, `visibility` and `source`.
 */
export function ownMemoryPredicate(agentId: string, filter: OwnMemoryFilter): (row: any) => boolean {
  const sources = new Set(filter.sources);
  return (row) => {
    if (typeof row?.agentId !== "string") return false;
    if (row.agentId !== agentId) return true;
    if (row.source !== undefined && row.source !== null) return sources.has(row.source);
    return filter.unlabelled === "shared"
      && typeof row.visibility === "string" && row.visibility.length > 0 && !isPrivateVisibility(row.visibility);
  };
}
