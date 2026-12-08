/**
 * The refusal-only identities: request paths with no success path under the
 * shipped policy and configuration, so their only executable contract is the
 * named refusal with no stored effect. The list is pinned here, independent of
 * the editable census manifests, so a later credential kind can enumerate and
 * repeat every one of them.
 *
 * Each entry carries a disposition:
 *   - witnessed: a check in this suite observes the refusal now (and, for a
 *     write, publish or tool call, that stored state is unchanged), through
 *     the named census manifest entry and form;
 *   - assigned: the named baseline check that will witness it.
 * An entry with neither, or with both, is a contract problem.
 */

import { HARPER_ACCESS_REFUSAL_ANSWER, HARPER_PUBLISH_REFUSAL_ANSWER } from "./harper-access-refusal";

export type RequiredRefusalKind = "tool-form" | "rest-verb" | "table-publish" | "oauth-root";

/** The baseline checks an unwitnessed entry may be assigned to. */
export const REFUSAL_ASSIGNEES = ["rest-baseline", "stream-baseline"] as const;
export type RefusalAssignee = (typeof REFUSAL_ASSIGNEES)[number];

export interface RefusalWitness {
  /**
   * Where the observed refusal is checked: "surface", the protocol surface
   * census manifest entry and form; "registration", a current-policy case
   * (test/helpers/current-policy-cases.ts) named by the registration census
   * manifest's coverage for that entry and verb (a REST verb, or "publish").
   */
  manifest: "surface" | "registration";
  entry: string;
  /** The surface form, or the REST verb or "publish". */
  form: string;
  /** The current-policy case id ("registration" witnesses only). */
  case?: string;
}

export interface RequiredRefusal {
  id: string;
  kind: RequiredRefusalKind;
  /** The credential kinds the refusal is required for. */
  credentials: readonly string[];
  /**
   * The named refusal. For a witnessed entry it equals the observed answer:
   * the census answer, or for a REST case "<status> <body>" (the answer of an
   * active authenticated caller; see REST_WRITE_CREDENTIALS), where "<path>"
   * stands for the request path, or for an MQTT publish case
   * "PUBACK <code> <reason>".
   */
  refusal: string;
  witnessed?: RefusalWitness;
  assigned?: { to: RefusalAssignee; reason: string };
}

const SOUL_SET_REFUSAL = "isError status 403 soul_write_requires_operator";

/** Harper's answer when a table's allow* method refuses a caller; cited in test/helpers/harper-access-refusal.ts. */
const HARPER_ACCESS_REFUSAL = HARPER_ACCESS_REFUSAL_ANSWER;

/**
 * The credential kinds each pinned refusal-only REST write path is required
 * for. The pinned refusal is the answer of the three active authenticated
 * kinds; an anonymous caller and a deactivated agent receive their 401 answers.
 */
export const REST_WRITE_CREDENTIALS = ["operator", "admin-agent", "agent", "anonymous", "deactivated"] as const;

const restVerbs = (table: string, refusal: string): RequiredRefusal[] =>
  (["post", "put", "patch", "delete"] as const).map((verb) => ({
    id: `rest-verb:${table} ${verb}`,
    kind: "rest-verb" as const,
    credentials: REST_WRITE_CREDENTIALS,
    refusal,
    witnessed: { manifest: "registration" as const, entry: table, form: verb, case: `${table}:${verb}:refused` },
  }));

export const REQUIRED_REFUSALS: readonly RequiredRefusal[] = [
  {
    id: "native-tool:soul_set native-text",
    kind: "tool-form",
    credentials: ["agent", "admin-agent"],
    refusal: SOUL_SET_REFUSAL,
    witnessed: { manifest: "surface", entry: "native-tool:soul_set", form: "native-text" },
  },
  {
    id: "native-tool:soul_set native-structured",
    kind: "tool-form",
    credentials: ["agent", "admin-agent"],
    refusal: SOUL_SET_REFUSAL,
    witnessed: { manifest: "surface", entry: "native-tool:soul_set", form: "native-structured" },
  },
  {
    id: "stdio-tool:soul_set stdio-text",
    kind: "tool-form",
    credentials: ["stdio-agent"],
    refusal: "isError auth_error soul_write_requires_operator",
    witnessed: { manifest: "surface", entry: "stdio-tool:soul_set", form: "stdio-text" },
  },
  // Refused by the table's allowCreate, allowUpdate and allowDelete (resources/InstructionVersion.ts), before its handlers.
  ...restVerbs("InstructionVersion", HARPER_ACCESS_REFUSAL),
  // Refused by the resource's write handlers (resources/MemoryHostSource.ts writelessRefusal).
  ...restVerbs("MemoryHostSource", '403 {"error":"MemoryHostSource REST writes are disabled; use POST/PUT `/Memory` for application pointer writes"}'),
  // Refused by each table's allowCreate (resources/AgentKeyRegistration.ts, resources/InstructionVersion.ts) before its publish handler.
  {
    id: "table-publish:AgentKeyRegistration",
    kind: "table-publish",
    credentials: ["operator"],
    refusal: HARPER_PUBLISH_REFUSAL_ANSWER,
    witnessed: { manifest: "registration", entry: "AgentKeyRegistration", form: "publish", case: "AgentKeyRegistration:publish:operator" },
  },
  {
    id: "table-publish:InstructionVersion",
    kind: "table-publish",
    credentials: ["operator"],
    refusal: HARPER_PUBLISH_REFUSAL_ANSWER,
    witnessed: { manifest: "registration", entry: "InstructionVersion", form: "publish", case: "InstructionVersion:publish:operator" },
  },
  {
    id: "oauth-root",
    kind: "oauth-root",
    credentials: ["anonymous"],
    refusal: "HTTP 404 Not found",
    witnessed: { manifest: "surface", entry: "oauth-action:GET (root)", form: "enabled-state" },
  },
];

/** Every problem with the pinned list itself: a missing, doubled or malformed disposition, or a repeated id. */
export function requiredRefusalProblems(list: readonly RequiredRefusal[] = REQUIRED_REFUSALS): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of list) {
    if (seen.has(r.id)) problems.push(`required refusal ${r.id} is listed twice`);
    seen.add(r.id);
    if (!r.credentials || r.credentials.length === 0) problems.push(`required refusal ${r.id} names no credential kind`);
    if (!r.refusal) problems.push(`required refusal ${r.id} names no refusal`);
    const has = [r.witnessed ? "witnessed" : null, r.assigned ? "assigned" : null].filter(Boolean);
    if (has.length === 0) problems.push(`required refusal ${r.id} has no disposition (neither witnessed nor assigned)`);
    if (has.length === 2) problems.push(`required refusal ${r.id} is both witnessed and assigned`);
    if (r.witnessed && (!r.witnessed.entry || !r.witnessed.form)) problems.push(`required refusal ${r.id} is witnessed without a manifest entry and form`);
    if (r.witnessed?.manifest === "registration" && !r.witnessed.case) problems.push(`required refusal ${r.id} is witnessed by the registration manifest without a case`);
    if (r.kind === "rest-verb" && r.witnessed) {
      const [table, verb] = r.id.replace(/^rest-verb:/, "").split(" ");
      const w = r.witnessed;
      if (w.entry !== table || w.form !== verb || (w.case !== undefined && w.case !== `${table}:${verb}:refused`)) {
        problems.push(`required refusal ${r.id} is witnessed by ${w.entry} ${w.form} case ${w.case}, not by its own table and verb`);
      }
    }
    if (r.assigned && (!(REFUSAL_ASSIGNEES as readonly string[]).includes(r.assigned.to) || !r.assigned.reason)) {
      problems.push(`required refusal ${r.id} is assigned without a known check and a reason`);
    }
  }
  return problems;
}

/** Counts by disposition, for reporting. */
export function requiredRefusalCounts(list: readonly RequiredRefusal[] = REQUIRED_REFUSALS): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of list) {
    const key = r.witnessed ? "witnessed" : r.assigned ? `assigned ${r.assigned.to}` : "none";
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
