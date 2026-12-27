// flair#3664 — the parser and the predicate of `ownMemoryFilter`.
import { describe, expect, test } from "bun:test";
import { ownMemoryPredicate, parseOwnMemoryFilter } from "../../resources/own-memory-filter.ts";

const VALID = { v: 1, sources: ["a"], unlabelled: "none" };
const names = (count: number) => Array.from({ length: count }, (_, i) => `s${i}`);

describe("parseOwnMemoryFilter", () => {
  test.each([
    ["no source", { v: 1, sources: [], unlabelled: "none" }],
    ["32 sources", { v: 1, sources: names(32), unlabelled: "shared" }],
    ["a source of 512 UTF-16 code units", { v: 1, sources: ["x".repeat(510) + "\u{1F600}"], unlabelled: "none" }],
    ["sources that differ in case or spaces", { v: 1, sources: ["a", "A", " a"], unlabelled: "none" }],
  ])("accepts %s and keeps the values", (_name, raw) => {
    expect(parseOwnMemoryFilter(raw)).toEqual({ filter: raw } as any);
  });

  test("returns a normalized copy: fixed key order, not the caller's array", () => {
    const raw = { unlabelled: "shared", sources: ["b", "a"], v: 1 };
    const parsed: any = parseOwnMemoryFilter(raw);
    raw.sources.push("c");
    expect(JSON.stringify(parsed.filter)).toBe('{"v":1,"sources":["b","a"],"unlabelled":"shared"}');
  });

  test.each([
    ["null", null, "is not an object"],
    ["an array", [VALID], "is not an object"],
    ["a string", "a", "is not an object"],
    ["an unknown key", { ...VALID, extra: 1 }, "has an unknown key"],
    ["a missing v", { sources: [], unlabelled: "none" }, ".v is not 1"],
    ["v 2", { ...VALID, v: 2 }, ".v is not 1"],
    ["v as a string", { ...VALID, v: "1" }, ".v is not 1"],
    ["missing sources", { v: 1, unlabelled: "none" }, ".sources is not an array"],
    ["sources as a string", { ...VALID, sources: "a" }, ".sources is not an array"],
    ["33 sources", { ...VALID, sources: names(33) }, ".sources has more than 32 entries"],
    ["an empty source", { ...VALID, sources: ["a", ""] }, ".sources has an entry that is not a string of 1 to 512"],
    ["a source of 513 UTF-16 code units", { ...VALID, sources: ["x".repeat(511) + "\u{1F600}"] }, ".sources has an entry that is not"],
    ["a source that is no string", { ...VALID, sources: [1] }, ".sources has an entry that is not"],
    ["a duplicate source", { ...VALID, sources: ["a", "a"] }, ".sources has a duplicate entry"],
    ["a missing unlabelled", { v: 1, sources: [] }, '.unlabelled is not "none" or "shared"'],
    ["another unlabelled", { ...VALID, unlabelled: "all" }, '.unlabelled is not "none" or "shared"'],
    ["unlabelled null", { ...VALID, unlabelled: null }, '.unlabelled is not "none" or "shared"'],
  ])("refuses %s and names the problem and the accepted form", (_name, raw, problem) => {
    const parsed: any = parseOwnMemoryFilter(raw);
    expect(parsed.filter).toBeUndefined();
    expect(parsed.error).toStartWith("ownMemoryFilter");
    expect(parsed.error).toContain(problem);
    expect(parsed.error).toContain('the accepted form is {"v":1,"sources":[0 to 32 distinct nonempty strings');
  });
});

describe("ownMemoryPredicate", () => {
  const VISIBILITIES = ["shared", "team", "", "private", null, undefined];
  const rows = (sources: unknown[], visibilities: unknown[]) =>
    sources.flatMap((source) => visibilities.map((visibility) => ({ source, visibility })));
  const ALL = rows(["a", "b", "ab", "a ", "A", "", null, undefined], VISIBILITIES);
  const listed = rows(["a", "b"], VISIBILITIES);
  const unlabelledShared = rows([null, undefined], ["shared", "team"]);

  test.each([
    { sources: ["a", "b"], unlabelled: "none", passing: listed },
    { sources: ["a", "b"], unlabelled: "shared", passing: [...listed, ...unlabelledShared] },
    { sources: [], unlabelled: "none", passing: [] },
    { sources: [], unlabelled: "shared", passing: unlabelledShared },
  ] as const)("sources $sources, unlabelled $unlabelled: exactly the named own rows and every teammate row pass", ({ sources, unlabelled, passing }) => {
    const passes = ownMemoryPredicate("me", { v: 1, sources: [...sources], unlabelled });
    expect(ALL.filter((row) => passes({ agentId: "me", ...row }))).toStrictEqual([...passing]);
    expect(ALL.filter((row) => passes({ agentId: "mate", ...row }))).toStrictEqual(ALL);
  });

  test("a row whose agentId is not a string does not pass", () => {
    const passes = ownMemoryPredicate("me", { v: 1, sources: ["a"], unlabelled: "shared" });
    for (const row of [{ source: "a" }, { agentId: null, source: "a" }, { agentId: 7, source: "a" }, null]) {
      expect(passes(row)).toBe(false);
    }
  });
});
