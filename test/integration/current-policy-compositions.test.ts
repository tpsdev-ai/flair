// Current-policy REST checks for scoped compositions, pointer state and
// version history (WorkspaceState, MemoryHostSource, InstructionVersion,
// SemanticSearch, BootstrapMemories and MemoryMaintenance), on one disposable
// Harper whose fixture also writes embedded rows through the signed Memory PUT
// path.
//
// Each case is defined in test/helpers/current-policy-cases.ts and named by the
// registration census manifest's coverage block for its registration and verb.
// A refused case checks the whole response for forbidden markers (when
// applicable) and, for refused writes, that the stored row (or its absence) or
// the stored table is unchanged, before it checks the answer: the exact answer
// when the request is refused, its status when rows are omitted, and its status
// and reported agent when a maintenance run is scoped to the caller. The last
// tests check that every required REST case and every REST case the manifest
// names for these registrations ran here and passed, and that each pinned
// refusal-only REST path is witnessed by one of them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stopHarper } from "../helpers/harper-lifecycle";
import { startPolicyFixture, type PolicyFixture } from "../helpers/current-policy-fixture";
import { COMPOSITION_CASES, COMPOSITION_REGISTRATIONS, coveredCaseIds, policyCoverageDiffs, REQUESTED_CREDENTIALS, requestedCredentialDiffs, requiredCaseDiffs, requiredCaseIds, restRefusalWitnessDiffs } from "../helpers/current-policy-cases";
import { REQUIRED_REFUSALS, requiredRefusalProblems } from "../helpers/required-refusals";
import type { CensusManifest } from "../helpers/registration-census";
import { REQUIRED_CASES } from "../helpers/required-cases";

const MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "registration-census-manifest.json"), "utf8"),
) as CensusManifest;

let fixture: PolicyFixture | undefined;
const passed = new Set<string>();

beforeAll(async () => {
  fixture = await startPolicyFixture({ embedded: true });
}, 240_000);

afterAll(async () => {
  if (fixture) await stopHarper(fixture.harper);
}, 60_000);

describe("current-policy REST checks for compositions, pointer state and version history", () => {
  test("the manifest's coverage and the pinned refusal-only list are consistent", () => {
    expect(policyCoverageDiffs(MANIFEST)).toEqual([]);
    expect(requiredRefusalProblems()).toEqual([]);
    expect(restRefusalWitnessDiffs(MANIFEST)).toEqual([]);
    expect(requiredCaseDiffs(MANIFEST)).toEqual([]);
  });

  for (const c of COMPOSITION_CASES) {
    test(`${c.registration} ${c.verb}: ${c.title}`, async () => {
      if (!fixture) throw new Error("the current-policy fixture did not start");
      await c.run(fixture);
      passed.add(c.id);
    }, 90_000);
  }

  test("every required REST case and every REST case the manifest names for these registrations ran and passed", () => {
    // The stream forms (subscribe, connect, publish) run in current-policy-streams.test.ts.
    expect(requiredCaseIds(COMPOSITION_REGISTRATIONS, REQUIRED_CASES, "rest").filter((id) => !passed.has(id))).toEqual([]);
    expect(coveredCaseIds(MANIFEST, COMPOSITION_REGISTRATIONS, "rest").filter((id) => !passed.has(id))).toEqual([]);
  });

  test("every pinned refusal-only REST path was witnessed by a passing case", () => {
    const rest = REQUIRED_REFUSALS.filter((r) => r.kind === "rest-verb" && r.witnessed?.manifest === "registration");
    expect(rest.length).toBe(8);
    expect(rest.filter((r) => !passed.has(r.witnessed!.case!)).map((r) => r.id)).toEqual([]);
  });

  test("each pinned refusal-only REST path's case sent a write request with every pinned credential", () => {
    const rest = REQUIRED_REFUSALS.filter((r) => r.kind === "rest-verb" && r.witnessed?.manifest === "registration");
    expect(requestedCredentialDiffs(REQUESTED_CREDENTIALS, rest)).toEqual([]);
  });
});
