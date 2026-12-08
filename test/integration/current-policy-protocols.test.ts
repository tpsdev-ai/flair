// Current-policy protocol checks: native MCP tools/call with OAuth access
// tokens, stdio MCP tools/call through the built adapter, and A2A JSON-RPC
// message/send and message/stream through both registrations of the adapter
// (/a2a and /A2AAdapter), on one disposable Harper
// that runs the authentication block `flair init` writes and serves /mcp with
// OAuth on.
//
// Harper runs a private composed copy of the built component with the
// catch-up read probe (test/fixtures/catchup-read-probe-2688/probe.js) added,
// so the message/stream cases can see which participant each catch-up read
// read, with whose identity, and that no read runs after a stream closes or
// its client disconnects.
//
// Each case is defined in test/helpers/current-policy-cases.ts
// (PROTOCOL_CASES) and named by the protocol surface manifest's case lists;
// the A2A cases are also named by the registration census manifest's coverage
// for their registration. A refused case checks the whole answer for the
// fixture's tracked markers and checks stored state or recorded catch-up reads before checking
// the exact answer, and runs its same-route allowed control (before the exact
// answer for send/stream-as-other, after for unscoped MCP, invalid soul_get
// keys and anonymous/deactivated A2A). The last test checks that every required
// protocol case and every protocol case a manifest names ran and passed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stopHarper } from "../helpers/harper-lifecycle";
import { startPolicyFixture, type PolicyFixture } from "../helpers/current-policy-fixture";
import { CATCHUP_READ_PROBE, componentWithReplayProbe, type ProbeComponent } from "../helpers/component-with-replay-probe";
import {
  PROTOCOL_CASES,
  PROTOCOL_REGISTRATIONS,
  committedSurfaceManifest,
  coveredCaseIds,
  policyCoverageDiffs,
  requiredCaseDiffs,
  requiredCaseIds,
  surfaceCaseDiffs,
  surfaceCaseIds,
} from "../helpers/current-policy-cases";
import { REQUIRED_CASES } from "../helpers/required-cases";
import type { CensusManifest } from "../helpers/registration-census";

const MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "registration-census-manifest.json"), "utf8"),
) as CensusManifest;
const SURFACE = committedSurfaceManifest();
const PROTOCOL_IDS = new Set(PROTOCOL_CASES.map((c) => c.id));

let composed: ProbeComponent | undefined;
let fixture: PolicyFixture | undefined;
const passed = new Set<string>();

beforeAll(async () => {
  composed = componentWithReplayProbe({ probe: CATCHUP_READ_PROBE });
  fixture = await startPolicyFixture({ root: composed.dir, harperBinDir: composed.sourceRoot, embedded: true, mcpOAuth: true });
}, 300_000);

afterAll(async () => {
  if (fixture) await stopHarper(fixture.harper);
  composed?.cleanup();
}, 60_000);

describe("current-policy protocol checks for MCP tools/call and A2A message/send and message/stream", () => {
  test("both manifests name every protocol case, and the required case list pins them", () => {
    expect(policyCoverageDiffs(MANIFEST)).toEqual([]);
    expect(surfaceCaseDiffs(SURFACE)).toEqual([]);
    expect(requiredCaseDiffs(MANIFEST, undefined, undefined, SURFACE)).toEqual([]);
  });

  for (const c of PROTOCOL_CASES) {
    test(`${c.registration} ${c.verb}: ${c.title}`, async () => {
      if (!fixture) throw new Error("the current-policy fixture did not start");
      await c.run(fixture);
      passed.add(c.id);
    }, 120_000);
  }

  test("every required protocol case and every protocol case a manifest names ran and passed", () => {
    expect(requiredCaseIds([...PROTOCOL_REGISTRATIONS, "mcp", "stdio"], REQUIRED_CASES).filter((id) => !passed.has(id))).toEqual([]);
    expect(coveredCaseIds(MANIFEST, PROTOCOL_REGISTRATIONS).filter((id) => !passed.has(id))).toEqual([]);
    expect(surfaceCaseIds(SURFACE).filter((id) => PROTOCOL_IDS.has(id) && !passed.has(id))).toEqual([]);
    expect(surfaceCaseIds(SURFACE).filter((id) => !PROTOCOL_IDS.has(id))).toEqual([]);
  });
});
