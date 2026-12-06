// Current-policy stream checks: MQTT table subscriptions and publishes over
// WebSocket, and the memory feed over server-sent events, on one disposable
// Harper that runs the authentication block `flair init` writes and serves MQTT
// over WebSocket on its HTTP port.
//
// Each case is defined in test/helpers/current-policy-cases.ts (STREAM_CASES)
// and named by the registration census manifest's coverage block for its
// registration and method. A refused publish checks every frame both sessions
// received and the whole stored table before and after, before it checks the
// PUBACK; each refused or withheld check runs only after an allowed marker was
// delivered on the same route. The last tests check that every required
// stream case and every stream case the manifest names ran and passed, and
// that the two pinned table-publish refusals are witnessed by them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stopHarper } from "../helpers/harper-lifecycle";
import { startPolicyFixture, type PolicyFixture } from "../helpers/current-policy-fixture";
import {
  STREAM_CASES,
  STREAM_REGISTRATIONS,
  coveredCaseIds,
  policyCoverageDiffs,
  REQUESTED_CREDENTIALS,
  requestedCredentialDiffs,
  requiredCaseDiffs,
  requiredCaseIds,
  restRefusalWitnessDiffs,
} from "../helpers/current-policy-cases";
import { REQUIRED_REFUSALS, requiredRefusalProblems } from "../helpers/required-refusals";
import { REQUIRED_CASES } from "../helpers/required-cases";
import type { CensusManifest } from "../helpers/registration-census";

const MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "registration-census-manifest.json"), "utf8"),
) as CensusManifest;

let fixture: PolicyFixture | undefined;
const passed = new Set<string>();

beforeAll(async () => {
  fixture = await startPolicyFixture({ mqttWebSocket: true });
}, 240_000);

afterAll(async () => {
  if (fixture) await stopHarper(fixture.harper);
}, 60_000);

describe("current-policy stream checks for MQTT table publishes and the memory feed", () => {
  test("the manifest's coverage and the pinned refusal-only list are consistent", () => {
    expect(policyCoverageDiffs(MANIFEST)).toEqual([]);
    expect(requiredRefusalProblems()).toEqual([]);
    expect(restRefusalWitnessDiffs(MANIFEST)).toEqual([]);
    expect(requiredCaseDiffs(MANIFEST)).toEqual([]);
  });

  for (const c of STREAM_CASES) {
    test(`${c.registration} ${c.verb}: ${c.title}`, async () => {
      if (!fixture) throw new Error("the current-policy fixture did not start");
      await c.run(fixture);
      passed.add(c.id);
    }, 90_000);
  }

  test("every required stream case and every stream case the manifest names ran and passed", () => {
    expect(requiredCaseIds(STREAM_REGISTRATIONS, REQUIRED_CASES, "stream").filter((id) => !passed.has(id))).toEqual([]);
    expect(coveredCaseIds(MANIFEST, STREAM_REGISTRATIONS, "stream").filter((id) => !passed.has(id))).toEqual([]);
  });

  test("every pinned table-publish refusal was witnessed by a passing case", () => {
    const publish = REQUIRED_REFUSALS.filter((r) => r.kind === "table-publish");
    expect(publish.map((r) => r.id)).toEqual(["table-publish:AgentKeyRegistration", "table-publish:InstructionVersion"]);
    expect(publish.filter((r) => r.witnessed?.manifest !== "registration" || !passed.has(r.witnessed.case!)).map((r) => r.id)).toEqual([]);
  });

  test("each pinned table-publish refusal's case sent a publish with every pinned credential", () => {
    expect(requestedCredentialDiffs(REQUESTED_CREDENTIALS, REQUIRED_REFUSALS.filter((r) => r.kind === "table-publish"))).toEqual([]);
  });
});
