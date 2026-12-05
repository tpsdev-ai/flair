// Current-policy REST checks for principal, credential and primary records
// (Agent, Credential, Memory and Soul), on one disposable Harper.
//
// Each case is defined in test/helpers/current-policy-cases.ts and named by the
// registration census manifest's coverage block for its registration and verb.
// A refused case checks the whole response for forbidden markers (when
// applicable) and, for refused writes, that the stored row (or its absence) is
// unchanged, before it checks the answer: the exact answer when the request is
// refused, its status when rows are omitted.
// The last test checks that every required REST case and every REST case the
// manifest names for these registrations ran here and passed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stopHarper } from "../helpers/harper-lifecycle";
import { startPolicyFixture, type PolicyFixture } from "../helpers/current-policy-fixture";
import { RECORD_CASES, RECORD_REGISTRATIONS, coveredCaseIds, policyCoverageDiffs, requiredCaseDiffs, requiredCaseIds } from "../helpers/current-policy-cases";
import type { CensusManifest } from "../helpers/registration-census";
import { REQUIRED_CASES } from "../helpers/required-cases";

const MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "registration-census-manifest.json"), "utf8"),
) as CensusManifest;

let fixture: PolicyFixture | undefined;
const passed = new Set<string>();

beforeAll(async () => {
  fixture = await startPolicyFixture();
}, 240_000);

afterAll(async () => {
  if (fixture) await stopHarper(fixture.harper);
}, 60_000);

describe("current-policy REST checks for principal, credential and memory records", () => {
  test("the manifests name every case and only defined cases", () => {
    expect(policyCoverageDiffs(MANIFEST)).toEqual([]);
    expect(requiredCaseDiffs(MANIFEST)).toEqual([]);
  });

  for (const c of RECORD_CASES) {
    test(`${c.registration} ${c.verb}: ${c.title}`, async () => {
      if (!fixture) throw new Error("the current-policy fixture did not start");
      await c.run(fixture);
      passed.add(c.id);
    }, 60_000);
  }

  test("every required REST case and every REST case the manifest names for these registrations ran and passed", () => {
    // The stream forms (subscribe, connect, publish) run in current-policy-streams.test.ts.
    expect(requiredCaseIds(RECORD_REGISTRATIONS, REQUIRED_CASES, "rest").filter((id) => !passed.has(id))).toEqual([]);
    expect(coveredCaseIds(MANIFEST, RECORD_REGISTRATIONS, "rest").filter((id) => !passed.has(id))).toEqual([]);
  });
});
