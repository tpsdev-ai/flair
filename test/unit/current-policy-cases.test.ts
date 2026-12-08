// Unit checks for the current-policy coverage contract
// (test/helpers/current-policy-cases.ts) against the registration census
// manifest and the protocol surface manifest.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CASED_REGISTRATIONS,
  POLICY_CASES,
  PROTOCOL_CASES,
  PROTOCOL_REGISTRATIONS,
  committedSurfaceManifest,
  coverageCounts,
  coveredCaseIds,
  policyCoverageDiffs,
  requiredCaseDiffs,
  requestedCredentialDiffs,
  requiredCaseIds,
  restRefusalWitnessDiffs,
  STREAM_REGISTRATIONS,
  surfaceCaseDiffs,
  surfaceCaseIds,
  type PolicyCase,
} from "../helpers/current-policy-cases";
import { HARPER_PUBLISH_REFUSAL_ANSWER } from "../helpers/harper-access-refusal";
import { parseEvents } from "../helpers/policy-streams";
import { REQUIRED_REFUSALS } from "../helpers/required-refusals";
import { REQUIRED_CASES } from "../helpers/required-cases";
import type { CensusManifest } from "../helpers/registration-census";

const manifest = (): CensusManifest =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "registration-census-manifest.json"), "utf8"));

describe("current-policy coverage contract", () => {
  test("the committed manifests give every entry a disposition and name every case", () => {
    expect(policyCoverageDiffs(manifest())).toEqual([]);
    expect(surfaceCaseDiffs(committedSurfaceManifest())).toEqual([]);
    const named = new Set([...coveredCaseIds(manifest()), ...surfaceCaseIds(committedSurfaceManifest())]);
    expect([...named].sort()).toEqual(POLICY_CASES.map((c) => c.id).sort());
    expect(coverageCounts(manifest())).toEqual({ cased: 14, deferred: 71, nonExecutable: 0 });
  });

  test("the pinned required cases are exactly the defined cases, each named by a manifest", () => {
    expect(requiredCaseDiffs(manifest())).toEqual([]);
    expect(REQUIRED_CASES.length).toBe(123);
    expect(requiredCaseIds(["Agent", "Credential", "Memory", "Soul"], REQUIRED_CASES, "rest").length + requiredCaseIds(["WorkspaceState", "MemoryHostSource", "InstructionVersion", "SemanticSearch", "BootstrapMemories", "MemoryMaintenance"], REQUIRED_CASES, "rest").length).toBe(92);
    expect(requiredCaseIds(STREAM_REGISTRATIONS, REQUIRED_CASES, "stream").length).toBe(10);
    expect(requiredCaseIds(PROTOCOL_REGISTRATIONS).length).toBe(14);
    expect(requiredCaseIds(["mcp"]).length).toBe(4);
    expect(requiredCaseIds(["stdio"]).length).toBe(3);
    expect(requiredCaseIds(CASED_REGISTRATIONS).length).toBe(116);
  });

  test("the protocol cases are marked in the surface manifest, and the A2A cases also in the registration coverage", () => {
    const surface = committedSurfaceManifest();
    const mcp = PROTOCOL_CASES.filter((c) => c.registration === "mcp").map((c) => c.id);
    expect(mcp).toEqual([
      "mcp:tools/call:memory_search-scoped",
      "mcp:tools/call:memory_search-unscoped-refused",
      "mcp:tools/call:soul_get-own-key",
      "mcp:tools/call:soul_get-invalid-key-refused",
    ]);
    for (const form of ["native-text", "native-structured"]) {
      expect((surface.entries["native-tool:memory_search"].forms[form] as { cases?: string[] }).cases).toEqual(mcp.slice(0, 2));
      expect((surface.entries["native-tool:soul_get"].forms[form] as { cases?: string[] }).cases).toEqual([...mcp.slice(2), "stdio:tools/call:soul_get-key-bound-matches-native"]);
    }
    const stdio = PROTOCOL_CASES.filter((c) => c.registration === "stdio").map((c) => c.id);
    expect(stdio).toEqual(["stdio:tools/call:soul_get-own-key", "stdio:tools/call:soul_get-invalid-key-refused", "stdio:tools/call:soul_get-key-bound-matches-native"]);
    expect((surface.entries["stdio-tool:soul_get"].forms["stdio-text"] as { cases?: string[] }).cases).toEqual(stdio);
    for (const reg of PROTOCOL_REGISTRATIONS) {
      expect(manifest().resources[reg].coverage!.post.cases).toEqual(PROTOCOL_CASES.filter((c) => c.registration === reg).map((c) => c.id));
    }
    for (const [entry, form] of [["native-tool:memory_get", "native-text"], ["native-tool:memory_get", "native-structured"], ["a2a-method:tasks/get", "rpc"]]) {
      expect(surface.entries[entry].forms[form].disposition).toBe("deferred");
    }
  });

  test("a required protocol case removed from the case list and both manifests fails by name", () => {
    const gone = "mcp:tools/call:memory_search-unscoped-refused";
    const surface = committedSurfaceManifest();
    for (const form of ["native-text", "native-structured"]) {
      const d = surface.entries["native-tool:memory_search"].forms[form] as { cases?: string[] };
      d.cases = d.cases!.filter((id) => id !== gone);
    }
    const cases = POLICY_CASES.filter((c) => c.id !== gone);
    expect(surfaceCaseDiffs(surface, cases)).toEqual([]);
    expect(requiredCaseDiffs(manifest(), cases, REQUIRED_CASES, surface)).toEqual([`required case ${gone} is not defined`, `required case ${gone} is named by neither manifest`]);

    const a2a = "A2AAdapter:post:send-as-other-refused";
    const m = manifest();
    m.resources.A2AAdapter.coverage!.post.cases = m.resources.A2AAdapter.coverage!.post.cases.filter((id) => id !== a2a);
    const s2 = committedSurfaceManifest();
    for (const k of ["a2a-method:message/send", "a2a-method:message/stream"]) {
      const d = s2.entries[k].forms.rpc as { cases?: string[] };
      d.cases = d.cases!.filter((id) => id !== a2a);
    }
    const c2 = POLICY_CASES.filter((c) => c.id !== a2a);
    expect(policyCoverageDiffs(m, c2)).toEqual([]);
    expect(surfaceCaseDiffs(s2, c2)).toEqual([]);
    expect(requiredCaseDiffs(m, c2, REQUIRED_CASES, s2)).toEqual([`required case ${a2a} is not defined`, `required case ${a2a} is named by neither manifest`]);
  });

  test("the surface case lists are checked against the cases by name", () => {
    const surface = committedSurfaceManifest();
    const text = surface.entries["native-tool:memory_search"].forms["native-text"] as { cases?: string[]; deferred?: string };
    text.cases = [...text.cases!, "mcp:tools/call:undefined-case", "a2a:post:exchange"];
    delete text.deferred;
    const structured = surface.entries["native-tool:memory_search"].forms["native-structured"] as { cases?: string[] };
    structured.cases = structured.cases!.filter((id) => id !== "mcp:tools/call:memory_search-scoped");
    surface.entries["a2a-method:tasks/get"].forms.rpc = { ...surface.entries["a2a-method:tasks/get"].forms.rpc, cases: ["a2a:post:operator"] } as never;
    const unmarked: PolicyCase = { id: "mcp:tools/call:unmarked", registration: "mcp", verb: "tools/call", kind: "allowed", title: "x", run: async () => {} };
    expect(surfaceCaseDiffs(surface, [...POLICY_CASES, unmarked])).toEqual([
      "surface a2a-method:tasks/get rpc names cases but is deferred",
      "surface a2a-method:tasks/get rpc names cases but does not say what is deferred",
      "surface a2a-method:tasks/get rpc names case a2a:post:operator, which does not run that form",
      "surface native-tool:memory_search native-text names cases but does not say what is deferred",
      "surface native-tool:memory_search native-text names case mcp:tools/call:undefined-case, which is not defined",
      "surface native-tool:memory_search native-text names case a2a:post:exchange, which does not run that form",
      "case mcp:tools/call:memory_search-scoped is not named by surface native-tool:memory_search native-structured",
      "case mcp:tools/call:unmarked is marked in neither manifest",
    ]);
  });

  test("the REST and stream forms partition the required and the named cases", () => {
    const registrations = [...CASED_REGISTRATIONS, "mcp", "stdio"];
    const rest = requiredCaseIds(registrations, REQUIRED_CASES, "rest");
    const stream = requiredCaseIds(registrations, REQUIRED_CASES, "stream");
    expect([...rest, ...stream].sort()).toEqual([...REQUIRED_CASES].sort());
    expect(stream.every((id) => ["subscribe", "connect", "publish"].includes(id.split(":")[1]))).toBe(true);
    expect(rest.some((id) => ["subscribe", "connect", "publish"].includes(id.split(":")[1]))).toBe(false);
    expect([...coveredCaseIds(manifest(), CASED_REGISTRATIONS, "rest"), ...coveredCaseIds(manifest(), CASED_REGISTRATIONS, "stream")].sort()).toEqual([...coveredCaseIds(manifest())].sort());
    expect(coveredCaseIds(manifest(), ["Memory"], "stream")).toEqual(["Memory:publish:operator"]);
  });

  test("a required stream case removed from both the case list and the manifest fails by name", () => {
    const gone = "AgentKeyRegistration:publish:operator";
    const m = manifest();
    m.resources.AgentKeyRegistration.coverage!.publish.cases = m.resources.AgentKeyRegistration.coverage!.publish.cases.filter((id) => id !== gone);
    const cases = POLICY_CASES.filter((c) => c.id !== gone);
    expect(policyCoverageDiffs(m, cases)).toEqual([]);
    expect(requiredCaseDiffs(m, cases)).toEqual([`required case ${gone} is not defined`, `required case ${gone} is named by neither manifest`]);
    expect(restRefusalWitnessDiffs(m, REQUIRED_REFUSALS, cases)).toEqual([`required refusal table-publish:AgentKeyRegistration names case ${gone}, which is not defined`]);
  });

  test("a required case removed from both the case list and the manifest fails by name", () => {
    const gone = "Credential:get:other-refused";
    const m = manifest();
    m.resources.Credential.coverage!.get.cases = m.resources.Credential.coverage!.get.cases.filter((id) => id !== gone);
    const cases = POLICY_CASES.filter((c) => c.id !== gone);
    expect(policyCoverageDiffs(m, cases)).toEqual([]);
    expect(requiredCaseDiffs(m, cases)).toEqual([`required case ${gone} is not defined`, `required case ${gone} is named by neither manifest`]);
    const extra: PolicyCase = { id: "Soul:get:unlisted", registration: "Soul", verb: "get", kind: "allowed", title: "x", run: async () => {} };
    expect(requiredCaseDiffs(manifest(), [...POLICY_CASES, extra])).toEqual(["case Soul:get:unlisted is not in the required case list"]);
    expect(requiredCaseDiffs(manifest(), POLICY_CASES, [...REQUIRED_CASES, REQUIRED_CASES[0]])).toEqual([`required case ${REQUIRED_CASES[0]} is listed twice`]);
  });

  test("case ids are unique and each cased registration has an allowed and a refused case", () => {
    const ids = POLICY_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const reg of CASED_REGISTRATIONS) {
      expect(POLICY_CASES.some((c) => c.registration === reg && c.kind === "allowed")).toBe(true);
      expect(POLICY_CASES.some((c) => c.registration === reg && c.kind === "refused")).toBe(true);
    }
  });

  test("an omitted registration, verb or deferral is named", () => {
    const m = manifest();
    delete m.resources.Soul.coverage;
    delete m.resources.Memory.coverage!.delete;
    m.resources.Agent.coverage!.post.deferred = "";
    const diffs = policyCoverageDiffs(m);
    expect(diffs).toContain("registration Soul has no coverage disposition");
    expect(diffs).toContain("coverage registration Soul has no coverage entry");
    expect(diffs).toContain("coverage Memory delete has no disposition");
    expect(diffs).toContain("coverage Agent post does not say what is deferred");
    expect(diffs).toContain("case Soul:get:verified is not named by the manifest's coverage");
  });

  test("an entry without exactly one disposition, or a class marked non-executable, is named", () => {
    const m = manifest();
    delete m.resources.FeedSouls.deferred;
    m.resources.ReflectMemories.nonExecutable = "x";
    m.states.enabled.resources.oauth.deferred = "";
    m.resources.Health.deferred = undefined;
    m.resources.Health.nonExecutable = "answers nothing";
    m.resources.Agent.deferred = "x";
    expect(policyCoverageDiffs(m)).toEqual([
      "registration Agent has more than one coverage disposition (coverage, deferred)",
      "registration FeedSouls has no coverage disposition",
      "registration Health is marked non-executable but is a resource class",
      "registration ReflectMemories has more than one coverage disposition (deferred, nonExecutable)",
      "registration ReflectMemories is marked non-executable but is a resource class",
      "registration oauth (enabled state) is deferred without a reason",
    ]);
  });

  test("a case the manifest omits, misplaces or does not define is named", () => {
    const m = manifest();
    m.resources.Credential.coverage!.get.cases = m.resources.Credential.coverage!.get.cases.filter((id) => id !== "Credential:get:other-refused");
    m.resources.Credential.coverage!.put.cases = ["Credential:post:stamped-owner"];
    m.resources.Agent.coverage!.delete.cases = ["Agent:delete:not-defined"];
    (m.resources.Memory.coverage as any).listen = { cases: [], deferred: "x" };
    expect(policyCoverageDiffs(m)).toEqual([
      "coverage Agent delete names case Agent:delete:not-defined, which is not defined",
      "coverage names case Credential:post:stamped-owner more than once",
      "coverage Credential put names case Credential:post:stamped-owner, which covers Credential post",
      "coverage Memory names verb listen, which is not a covered method of the registration",
      "case Credential:get:other-refused is not named by the manifest's coverage",
    ]);
  });

  test("a coverage block on an entry outside the cased registrations is named", () => {
    const m = manifest();
    delete m.resources.FeedSouls.deferred;
    m.resources.FeedSouls.coverage = { post: { cases: [], deferred: "x" } };
    expect(policyCoverageDiffs(m)).toEqual(["registration FeedSouls has a per-method coverage block but is not a cased registration"]);
  });

  test("a case defined for a registration outside the contract is not required", () => {
    const extra: PolicyCase = { id: "Other:get:x", registration: "Other", verb: "get", kind: "allowed", title: "x", run: async () => {} };
    expect(policyCoverageDiffs(manifest(), [...POLICY_CASES, extra])).toEqual([]);
  });

  test("each pinned refusal-only path a registration-manifest case witnesses is named by its coverage, declares every pinned credential and pins the same answer", () => {
    expect(restRefusalWitnessDiffs(manifest())).toEqual([]);
    const cases = POLICY_CASES.map((c) =>
      c.id === "InstructionVersion:patch:refused" ? { ...c, refusal: "403 other" }
      : c.id === "MemoryHostSource:delete:refused" ? { ...c, credentials: ["operator", "agent", "anonymous", "deactivated"] }
      : c.id === "InstructionVersion:publish:operator" ? { ...c, refusal: "PUBACK 0x80" }
      : c,
    );
    const m = manifest();
    m.resources.InstructionVersion.coverage!.delete.cases = [];
    const list = REQUIRED_REFUSALS.map((r) => (r.id === "rest-verb:MemoryHostSource put" ? { ...r, witnessed: { ...r.witnessed!, case: "MemoryHostSource:put:missing" } } : r));
    expect(restRefusalWitnessDiffs(m, list, cases)).toEqual([
      `required refusal rest-verb:InstructionVersion patch: case InstructionVersion:patch:refused pins "403 other", not ${JSON.stringify(REQUIRED_REFUSALS.find((r) => r.id === "rest-verb:InstructionVersion patch")!.refusal)}`,
      "required refusal rest-verb:InstructionVersion delete: case InstructionVersion:delete:refused is not named by the coverage of InstructionVersion delete",
      "required refusal rest-verb:MemoryHostSource put names case MemoryHostSource:put:missing, which is not defined",
      "required refusal rest-verb:MemoryHostSource delete: case MemoryHostSource:delete:refused does not declare credential admin-agent",
      `required refusal table-publish:InstructionVersion: case InstructionVersion:publish:operator pins "PUBACK 0x80", not ${JSON.stringify(HARPER_PUBLISH_REFUSAL_ANSWER)}`,
    ]);
  });

  test("a pinned credential a witness case sent no write or publish request with is named", () => {
    const witnessed = REQUIRED_REFUSALS.filter((r) => r.witnessed?.manifest === "registration");
    expect(witnessed.length).toBe(10);
    const all = new Map(witnessed.map((r) => [r.witnessed!.case!, new Set(r.credentials)]));
    expect(requestedCredentialDiffs(all, REQUIRED_REFUSALS)).toEqual([]);
    const requested = new Map(all);
    requested.set("MemoryHostSource:post:refused", new Set(["operator", "agent", "anonymous", "deactivated"]));
    requested.delete("InstructionVersion:publish:operator");
    expect(requestedCredentialDiffs(requested, REQUIRED_REFUSALS)).toEqual([
      "required refusal rest-verb:MemoryHostSource post: case MemoryHostSource:post:refused sent no write or publish request with credential admin-agent",
      "required refusal table-publish:InstructionVersion: case InstructionVersion:publish:operator sent no write or publish request with credential operator",
    ]);
  });
});

describe("memory feed frames", () => {
  test("only frames a blank line terminates are parsed as events", () => {
    const frame = (id: string) => `event: put\ndata: ${JSON.stringify({ id, type: "put", value: { content: `marker-${id}` } })}`;
    expect(parseEvents(`${frame("a")}\n\n${frame("b")}\n\n`).map((e) => e.id)).toEqual(["a", "b"]);
    expect(parseEvents(`${frame("a")}\n\n${frame("b")}`).map((e) => e.id)).toEqual(["a"]);
  });
});
