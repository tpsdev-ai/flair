/**
 * restored-skill-3602.test.ts — flair#3602: what resources/restored-skill.ts accepts as one archived skill, and which
 * rows it plans to write for each state of the instance.
 */
import { describe, expect, test } from "bun:test";
import { archivedSkillChain, decideSkill } from "../../resources/restored-skill.ts";
import { ServerRowValidatorMissingError } from "../../resources/server-row-validation.ts";

type Row = Record<string, any>;
const NOW = "2025-06-01T08:00:00.000Z";
const day = (n: number) => `2025-05-0${n}T08:00:00.000Z`;
/** An expiry that has passed today, but not at NOW: the rules go by the time that they are given. */
const JULY = "2025-07-01T00:00:00.000Z";
const table = {
  name: "Memory", primaryKey: "id", attributes: [{ name: "usageCount", type: "Int" }],
  prototype: { validate(row: Row) { if (!Number.isInteger(row.usageCount)) throw new Error("not a number"); } },
};

const version = (n: number, extra: Row = {}): Row => ({
  id: `v${n}`, agentId: "ada", skillSubjectId: "v1", ...(n > 1 && { supersedes: `v${n - 1}` }), content: `text ${n}`, tags: ["skill"],
  durability: "persistent", visibility: "shared", metadata: '{"name":"tidy"}', createdAt: day(n), usageCount: 2, archived: false, ...extra,
});
const closed = (n: number, extra: Row = {}): Row => version(n, { validTo: day(n + 1), ...extra });
/** An updated skill: v1 closed, v2 open. */
const UPDATED = [closed(1), version(2)];
/** The same skill, removed. */
const REMOVED = [closed(1), closed(2)];

describe("the versions of one archived skill", () => {
  const chainOf = (versions: unknown): any => archivedSkillChain(table, versions, Date.parse(NOW));

  test("come back with the current one last, whatever order they were sent in", () => {
    const sent = [version(3), closed(1), closed(2)];
    expect(chainOf(sent)).toEqual({ chain: [sent[1], sent[2], sent[0]] });
    expect(chainOf([{ ...version(1), skillSubjectId: undefined }])).toHaveProperty("chain");
    expect(chainOf([closed(1, { validTo: NOW }), version(2)])).toHaveProperty("chain");
  });

  test("can begin with one that superseded an ordinary memory", () => {
    const first = closed(1, { supersedes: "note", skillSubjectId: "note" });
    const second = version(2, { skillSubjectId: "note" });
    expect(chainOf([first, second])).toEqual({ chain: [first, second] });
  });

  test("can begin with one that superseded a version from before the subject was stored", () => {
    for (const first of [version(2, { skillSubjectId: "v2" }), version(2, { skillSubjectId: undefined })]) {
      expect(chainOf([first])).toEqual({ chain: [first] });
      expect(chainOf([version(3, { skillSubjectId: "v2" }), { ...first, validTo: day(3) }])).toHaveProperty("chain.length", 2);
    }
  });

  test("can hold versions that a replace has closed beside the current one", () => {
    const back = [closed(1), closed(3), version(2)];
    expect(chainOf([back[1], back[2], back[0]])).toEqual({ chain: back });
    const continued = [closed(1), closed(2, { validTo: day(6) }), closed(3), version(4, { supersedes: "v2" })];
    expect(chainOf(continued)).toEqual({ chain: continued });
    expect(chainOf([version(1), closed(2)])).toEqual({ chain: [closed(2), version(1)] });
  });

  test("with none open, the one that was closed last is the current one", () => {
    const mark = { archived: true };
    const ends: [Row[], string][] = [
      [[closed(1), closed(2, { validTo: day(9) }), closed(3)], "v2"],
      [[closed(1, { validTo: day(9) }), closed(2)], "v1"],
      [[closed(1), closed(2, { validTo: day(9) }), version(3, mark)], "v3"],
      [[version(1, mark), closed(2)], "v2"],
      [[version(1, mark), closed(2, { validTo: "1969-01-01T00:00:00.000Z" })], "v2"],
      [[version(1, mark), version(2, mark)], "v2"],
      [[closed(2, { validTo: day(5) }), closed(1, { validTo: day(5) })], "v2"],
      [[closed(1), version(2, { expiresAt: day(3) }), closed(3, { supersedes: "v1", validTo: day(9) })], "v2"],
    ];
    for (const [versions, last] of ends) expect(chainOf(versions).chain.at(-1).id).toBe(last);
    // Two that supersede the same version and were closed at the same time: the order of the list does not matter.
    const twins = [closed(1), closed(2, { validTo: day(9) }), closed(3, { supersedes: "v1", validTo: day(9) })];
    for (const versions of [twins, [...twins].reverse()]) expect(chainOf(versions)).toEqual({ chain: twins });
  });

  test("are open or expired by the time that is given", () => {
    expect(chainOf([version(1, { expiresAt: JULY }), version(2)])).toEqual({ id: "v1", field: "validTo" });
    expect(chainOf([version(1, { expiresAt: day(3) }), version(2)])).toHaveProperty("chain");
  });

  test("may be removed, archived or expired", () => {
    for (const last of [closed(2), version(2, { archived: true }), version(2, { expiresAt: day(3) }), version(2, { expiresAt: "2999-01-01T00:00:00Z" })]) {
      expect(chainOf([closed(1), last])).toEqual({ chain: [closed(1), last] });
    }
  });

  const cases: [string, unknown, { id?: string; field: string }][] = [
    ["no list", { 0: version(1) }, { field: "versions" }],
    ["no version", [], { field: "versions" }],
    ["a version that is null", [null], { field: "id" }],
    ["no id", [version(1, { id: undefined })], { field: "id" }],
    ["an empty id", [version(1, { id: "" })], { field: "id" }],
    ["one id twice", [closed(1), version(1)], { id: "v1", field: "id" }],
    ["a value of the wrong type", [version(1, { usageCount: "2" })], { id: "v1", field: "usageCount" }],
    ["no text", [version(1, { content: null })], { id: "v1", field: "content" }],
    ["no skill tag", [closed(1), version(2, { tags: ["note"] })], { id: "v2", field: "tags" }],
    ["no agent", [version(1, { agentId: "" })], { id: "v1", field: "agentId" }],
    ["two agents", [closed(1), version(2, { agentId: "bob" })], { id: "v2", field: "agentId" }],
    ["two skills", [closed(1), version(2, { skillSubjectId: "v2" })], { id: "v2", field: "skillSubjectId" }],
    ["an unknown visibility", [version(1, { visibility: "public" })], { id: "v1", field: "visibility" }],
    ["one metadata key twice", [version(1, { metadata: '{"name":"a","name":"b"}' })], { id: "v1", field: "metadata" }],
    ["an end that is no time", [closed(1, { validTo: "soon" }), version(2)], { id: "v1", field: "validTo" }],
    ["an end without a zone", [closed(1, { validTo: "2025-05-02T08:00:00" }), version(2)], { id: "v1", field: "validTo" }],
    ["an end that is still to come", [closed(1, { validTo: "2025-06-01T08:00:00.001Z" }), version(2)], { id: "v1", field: "validTo" }],
    ["the same on an archived version", [closed(1, { validTo: "2999-01-01T00:00:00Z", archived: true })], { id: "v1", field: "validTo" }],
    ["an expiry that is no time", [version(1, { expiresAt: "soon" })], { id: "v1", field: "expiresAt" }],
    ["an expiry without a zone", [version(1, { expiresAt: "2025-05-02T08:00:00" })], { id: "v1", field: "expiresAt" }],
    ["two open versions", [version(1), version(2)], { id: "v1", field: "validTo" }],
    ["two open versions beside a closed one", [closed(1), version(2), version(3, { supersedes: "v1" })], { id: "v2", field: "validTo" }],
    ["a second first version", [closed(1), version(2, { supersedes: "other" })], { id: "v2", field: "supersedes" }],
    ["a first version without the subject", [version(2, { supersedes: "other" })], { id: "v2", field: "supersedes" }],
    ["a gap in the middle", [closed(1), version(3)], { id: "v3", field: "supersedes" }],
    ["a gap at the start", [version(4), closed(3)], { id: "v3", field: "supersedes" }],
    ["a circle", [closed(1, { supersedes: "v2" }), version(2)], { id: "v1", field: "supersedes" }],
    ["a circle beside the chain", [closed(1), closed(2, { supersedes: "v3" }), closed(3)], { id: "v2", field: "supersedes" }],
  ];
  for (const [name, versions, problem] of cases) test(`are refused for ${name}`, () => expect(chainOf(versions)).toEqual(problem));

  test("a missing validator is an error, not a field that cannot be restored", () => {
    expect(() => archivedSkillChain({ name: "Memory" }, [version(1)], 0)).toThrow(ServerRowValidatorMissingError);
  });
});

describe("what is written", () => {
  interface Case { archived: Row[]; restored?: Row[]; stored: Row[]; sameName?: boolean }
  const decide = ({ archived, restored = archived, stored, sameName = false }: Case, replace: boolean): unknown[] => {
    const { outcome, write, close, id } = decideSkill(archived, restored, stored, { replace, sameName, now: NOW });
    return [outcome, write.map((row) => row.id), close.map(({ row }) => row.id), ...(id ? [id] : [])];
  };
  /** Outcome, ids written in full, ids of which only the closing state changes, the id that led to the outcome. */
  type Expected = [outcome: string, written?: string[], closed?: string[], taken?: string];
  const inFull = ([outcome, written = [], closed = [], ...taken]: Expected) => [outcome, written, closed, ...taken] as unknown[];
  const vector = (model: string) => (row: Row): Row => ({ ...row, embedding: [Number(model[1]), 0], embeddingModel: model, contentHash: model });
  const table: [string, Case, Expected, Expected][] = [
    ["nothing of the skill is here", { archived: UPDATED, stored: [] }, ["stored", ["v1", "v2"]], ["stored", ["v1", "v2"]]],
    ["nothing is here, the archived skill is removed", { archived: REMOVED, stored: [] }, ["stored", ["v1", "v2"]], ["stored", ["v1", "v2"]]],
    ["everything is as archived", { archived: UPDATED, stored: UPDATED }, ["unchanged"], ["unchanged"]],
    ["a stored version does not say whether it is archived", { archived: UPDATED, stored: [closed(1, { archived: undefined }), version(2, { archived: undefined })] }, ["unchanged"], ["unchanged"]],
    ["everything is as archived, removed", { archived: REMOVED, stored: REMOVED }, ["unchanged"], ["unchanged"]],
    ["only bookkeeping differs", { archived: UPDATED, stored: [closed(1, { usageCount: 7 }), version(2, { lastReflected: NOW })] }, ["unchanged"], ["updated", ["v1", "v2"]]],
    ["an older state is here", { archived: UPDATED, stored: [version(1)] }, ["updated", ["v2"], ["v1"]], ["updated", ["v1", "v2"]]],
    ["only the current version is here", { archived: UPDATED, stored: [version(2)] }, ["updated", ["v1"]], ["updated", ["v1"]]],
    ["the archive says removed, the version is open here", { archived: REMOVED, stored: UPDATED }, ["removed", [], ["v2"]], ["removed", ["v2"]]],
    ["the archive says removed after a version that is not here", { archived: REMOVED, stored: [version(1)] }, ["removed", ["v2"], ["v1"]], ["removed", ["v1", "v2"]]],
    ["the archive says removed, the last version is not here", { archived: REMOVED, stored: [closed(1)] }, ["updated", ["v2"]], ["updated", ["v2"]]],
    ["the first version is open here and not in the archive", { archived: [closed(2), version(3)], stored: [version(1)] }, ["newer_here", [], [], "v1"], ["updated", ["v2", "v3"], ["v1"]]],
    ["a version that the archive does not have is closed here", { archived: UPDATED, stored: [closed(1), version(2), closed(3)] }, ["unchanged"], ["unchanged"]],
    ["a newer version is open here", { archived: UPDATED, stored: [closed(1), closed(2), version(3)] }, ["newer_here", [], [], "v3"], ["updated", ["v2"], ["v3"]]],
    ["a newer version is open here, the archive says removed", { archived: REMOVED, stored: [...REMOVED, version(3)] }, ["newer_here", [], [], "v3"], ["removed", [], ["v3"]]],
    ["the skill was removed here", { archived: UPDATED, stored: REMOVED }, ["removed_here", [], [], "v2"], ["updated", ["v2"]]],
    ["the skill was removed here, and the archived current version is not here", { archived: UPDATED, stored: [closed(1)] }, ["removed_here", [], [], "v2"], ["updated", ["v2"]]],
    ["a version that is closed here has other archive marks", { archived: UPDATED, stored: [closed(1, { archived: true, archivedAt: day(5) }), version(2)] }, ["unchanged"], ["updated", ["v1"]]],
    ["the skill was removed here at another time", { archived: REMOVED, stored: [closed(1), closed(2, { validTo: day(9) })] }, ["unchanged"], ["updated", ["v2"]]],
    ["the skill was removed here by a mark", { archived: REMOVED, stored: [closed(1), version(2, { archived: true })] }, ["unchanged"], ["updated", ["v2"]]],
    ["the archived current version is closed here, an older one is open", { archived: UPDATED, stored: [version(1), closed(2)] }, ["removed_here", [], [], "v2"], ["updated", ["v1", "v2"]]],
    ["a replace here closed the archived current version", { archived: [closed(1), closed(2), version(3)], stored: [closed(1), version(2), closed(3)] }, ["removed_here", [], [], "v3"], ["updated", ["v2", "v3"]]],
    ["the state after a replace is here", { archived: [closed(1), closed(3), version(2)], stored: [closed(1), version(2), closed(3)] }, ["unchanged"], ["unchanged"]],
    ["the state after a replace, nothing is here", { archived: [closed(1), closed(3), version(2)], stored: [] }, ["stored", ["v1", "v3", "v2"]], ["stored", ["v1", "v3", "v2"]]],
    ["another vector is here", { archived: UPDATED.map(vector("m1")), stored: UPDATED.map(vector("m2")) }, ["unchanged"], ["updated", ["v1", "v2"]]],
    ["another vector is here, and the archive says removed", { archived: REMOVED.map(vector("m1")), stored: UPDATED.map(vector("m2")) }, ["removed", [], ["v2"]], ["removed", ["v1", "v2"]]],
    ["the archived version is open by the given time, and closed here", { archived: [version(1, { expiresAt: JULY })], stored: [closed(1, { expiresAt: JULY })] }, ["removed_here", [], [], "v1"], ["updated", ["v1"]]],
    ["the archive says removed, the version is open here by the given time", { archived: [closed(1, { expiresAt: JULY })], stored: [version(1, { expiresAt: JULY })] }, ["removed", [], ["v1"]], ["removed", ["v1"]]],
    ["one id has another text here", { archived: UPDATED, stored: [closed(1, { content: "mine" }), version(2)] }, ["differs_here", [], [], "v1"], ["updated", ["v1"]]],
    ["an open version has another visibility here", { archived: UPDATED, stored: [closed(1), version(2, { visibility: "private" })] }, ["differs_here", [], [], "v2"], ["updated", ["v2"]]],
    ["a version has another creation time here", { archived: UPDATED, stored: [closed(1), version(2, { createdAt: day(9) })] }, ["differs_here", [], [], "v2"], ["updated", ["v2"]]],
    ["a version has expired here, and the archive has no expiry", { archived: UPDATED, stored: [closed(1), version(2, { expiresAt: day(3) })] }, ["differs_here", [], [], "v2"], ["updated", ["v2"]]],
    ["one id is the skill of another agent", { archived: UPDATED, stored: [version(2, { agentId: "bob" })] }, ["id_taken", [], [], "v2"], ["id_taken", [], [], "v2"]],
    ["a version is stored here without its subject, which is its own id", { archived: UPDATED, stored: [closed(1, { skillSubjectId: undefined }), version(2)] }, ["unchanged"], ["unchanged"]],
    // Its later versions here would have its own id as the subject.
    ["a version is stored here without its subject, which is the memory that it superseded", { archived: [closed(1, { supersedes: "note", skillSubjectId: "note" })], stored: [closed(1, { supersedes: "note", skillSubjectId: undefined })] }, ["id_taken", [], [], "v1"], ["id_taken", [], [], "v1"]],
    ["one id is another skill of the agent", { archived: UPDATED, stored: [version(2, { skillSubjectId: "other" })] }, ["id_taken", [], [], "v2"], ["id_taken", [], [], "v2"]],
    ["one id is an ordinary memory", { archived: UPDATED, stored: [version(2, { tags: ["note"] })] }, ["id_taken", [], [], "v2"], ["id_taken", [], [], "v2"]],
    ["another agent's skill has the subject", { archived: UPDATED, stored: [version(9, { agentId: "bob" })] }, ["id_taken", [], [], "v9"], ["id_taken", [], [], "v9"]],
    ["another open skill has the name", { archived: UPDATED, stored: [], sameName: true }, ["same_name_here"], ["same_name_here"]],
    ["another open skill has the name, nothing to write", { archived: UPDATED, stored: UPDATED, sameName: true }, ["unchanged"], ["unchanged"]],
    // The order: another text and the same name decide before the states above them.
    ["another text, and a newer version", { archived: UPDATED, stored: [closed(1, { content: "mine" }), closed(2), version(3)] }, ["differs_here", [], [], "v1"], ["updated", ["v1", "v2"], ["v3"]]],
    ["another text in the version that the archive closes", { archived: REMOVED, stored: [closed(1), version(2, { content: "mine" })] }, ["differs_here", [], [], "v2"], ["removed", ["v2"]]],
    ["the same name, and removed here", { archived: UPDATED, stored: REMOVED, sameName: true }, ["same_name_here"], ["same_name_here"]],
    ["the same name, and a newer version", { archived: UPDATED, stored: [closed(1), closed(2), version(3)], sameName: true }, ["same_name_here"], ["same_name_here"]],
    ["another text, and the same name", { archived: UPDATED, stored: [closed(1, { content: "mine" }), version(2)], sameName: true }, ["differs_here", [], [], "v1"], ["same_name_here"]],
    ["another agent's row, and the same name", { archived: UPDATED, stored: [version(2, { agentId: "bob" })], sameName: true }, ["id_taken", [], [], "v2"], ["id_taken", [], [], "v2"]],
    ["another agent's row, and another text", { archived: UPDATED, stored: [closed(1, { content: "mine" }), version(2, { agentId: "bob" })] }, ["id_taken", [], [], "v2"], ["id_taken", [], [], "v2"]],
  ];
  for (const [name, state, merge, replace] of table) {
    test(`${name}: merge ${merge[0]}, replace ${replace[0]}`, () => {
      expect(decide(state, false)).toEqual(inFull(merge));
      expect(decide(state, true)).toEqual(inFull(replace));
    });
  }

  test("closing a stored version changes its closing state and nothing else", () => {
    const stored = version(2, { usageCount: 7 });
    const merge = decideSkill(REMOVED, REMOVED, [closed(1), stored], { replace: false, sameName: false, now: NOW });
    expect(merge.close).toEqual([{ row: stored, state: { validTo: day(3), archived: false, archivedAt: null, archivedBy: null } }]);
    const how = { archived: true, archivedAt: day(3), archivedBy: "admin" };
    expect(decideSkill([version(1, how)], [version(1, how)], [version(1)], { replace: false, sameName: false, now: NOW }).close)
      .toEqual([{ row: version(1), state: { validTo: null, ...how } }]);
    const newer = decideSkill(UPDATED, UPDATED, [...UPDATED, version(3)], { replace: true, sameName: false, now: NOW });
    expect(newer.close).toEqual([{ row: version(3), state: { validTo: NOW } }]);
  });

  test("the ordinary memory that the skill began with stays as it is", () => {
    const skill = [version(1, { supersedes: "note", skillSubjectId: "note" })];
    const note = version(1, { id: "note", skillSubjectId: "note", tags: ["note"], validTo: day(1) });
    for (const replace of [false, true]) {
      expect(decide({ archived: skill, stored: [note] }, replace)).toEqual(["stored", ["v1"], []]);
      expect(decide({ archived: UPDATED, stored: [{ ...note, skillSubjectId: "v1" }] }, replace)).toEqual(["id_taken", [], [], "note"]);
    }
  });

  test("that memory is found also when a replace went back to the first version", () => {
    const [first, second] = [version(1, { supersedes: "note", skillSubjectId: "note" }), closed(2, { skillSubjectId: "note" })];
    const note = version(1, { id: "note", skillSubjectId: "note", tags: ["note"], validTo: day(1) });
    for (const replace of [false, true]) expect(decide({ archived: [second, first], stored: [note, first, second] }, replace)).toEqual(["unchanged", [], []]);
  });

  test("another agent's ordinary memory under the superseded id is not the one that the skill began with", () => {
    const skill = [version(1, { supersedes: "note", skillSubjectId: "note" })];
    const note = version(1, { id: "note", agentId: "bob", skillSubjectId: null, tags: ["note"] });
    for (const replace of [false, true]) expect(decide({ archived: skill, stored: [note] }, replace)).toEqual(["id_taken", [], [], "note"]);
  });

  test("a row from before the subject field is a version of its own id", () => {
    const { skillSubjectId: _, ...old } = version(1);
    expect(decide({ archived: UPDATED, stored: [old] }, false)).toEqual(["updated", ["v2"], ["v1"]]);
  });

  test("what the server stamps, or stores for a missing field, is no change", () => {
    const { archived: _, visibility: __, createdAt: ___, ...archived } = version(1);
    const stored = version(1, { _safetyFlags: ["x"], _skillScan: "x", embeddedContentHash: "x", retrievalCount: 4, provenance: "x", updatedAt: NOW });
    for (const replace of [false, true]) expect(decide({ archived: [archived], stored: [stored] }, replace)).toEqual(["unchanged", [], []]);
  });

  describe("a closed version that fails the content checks is stored as private", () => {
    const flags = { visibility: "private", _safetyFlags: ["skill:x"] };
    const failing = { archived: UPDATED, restored: [closed(1, flags), version(2)] };
    test("a second restore finds it unchanged", () => {
      for (const replace of [false, true]) expect(decide({ ...failing, stored: failing.restored }, replace)).toEqual(["unchanged", [], []]);
    });
    test("the row that was shared here before the check existed: merge leaves it, replace makes it private", () => {
      expect(decide({ ...failing, stored: UPDATED }, false)).toEqual(["unchanged", [], []]);
      expect(decide({ ...failing, stored: UPDATED }, true)).toEqual(["updated", ["v1"], []]);
    });
    test("the check no longer fails it: merge leaves it private, replace stores it as archived", () => {
      expect(decide({ archived: UPDATED, stored: failing.restored }, false)).toEqual(["unchanged", [], []]);
      expect(decide({ archived: UPDATED, stored: failing.restored }, true)).toEqual(["updated", ["v1"], []]);
    });
    test("merge closes the version that is open here, and it becomes private with its flags", () => {
      const plan = decideSkill(failing.archived, failing.restored, [version(1)], { replace: false, sameName: false, now: NOW });
      expect(plan.close).toEqual([{ row: version(1), state: { validTo: day(2), archived: false, archivedAt: null, archivedBy: null, ...flags } }]);
    });
  });

  test("text that today's rules would store otherwise is the same version as archived", () => {
    const state = { archived: [version(1, { durability: "permanent" })], restored: [version(1)] };
    expect(decide({ ...state, stored: state.archived }, false)).toEqual(["unchanged", [], []]);
    expect(decide({ ...state, stored: state.archived }, true)).toEqual(["updated", ["v1"], []]);
    for (const replace of [false, true]) expect(decide({ ...state, stored: state.restored }, replace)).toEqual(["unchanged", [], []]);
  });
});
