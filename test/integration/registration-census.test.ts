// Registration census against a real Harper.
//
// The running application's resource registrations, method descriptors and
// HTTP mounts are compared with the committed manifest
// (test/fixtures/registration-census-manifest.json) with MCP over HTTP
// disabled and enabled. Every configured input must resolve to a manifest
// entry. A difference fails by name; the manifest is never regenerated here.
// This checks registration accounting only, not request authorization.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarpers, type HarperInstance } from "../helpers/harper-lifecycle";
import { assertProductionAuth, withProductionAuth } from "../helpers/production-auth";
import {
  CensusObservationError,
  assertDisposableInstance,
  assertNoDifferences,
  censusCounts,
  compareMounts,
  compareRegistrations,
  memberOwners,
  observeCensus,
  observeMounts,
  reconcileInputs,
  type CensusManifest,
  type ObservedCensus,
} from "../helpers/registration-census";

const REPO = join(import.meta.dir, "..", "..");
const MANIFEST = JSON.parse(
  readFileSync(join(REPO, "test", "fixtures", "registration-census-manifest.json"), "utf8"),
) as CensusManifest;
const ISSUER = "https://census.flair.internal";

const STATES = {
  disabled: {
    FLAIR_MCP_OAUTH: undefined,
    FLAIR_MCP_ISSUER: undefined,
    OAUTH_GITHUB_CLIENT_ID: undefined,
    OAUTH_GITHUB_CLIENT_SECRET: undefined,
    OAUTH_GITHUB_REDIRECT_URI: undefined,
  },
  enabled: {
    FLAIR_MCP_OAUTH: "true",
    FLAIR_MCP_ISSUER: ISSUER,
    OAUTH_GITHUB_CLIENT_ID: "census-client",
    OAUTH_GITHUB_CLIENT_SECRET: "census-client-value",
    OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
  },
} as const;
type State = keyof typeof STATES;

const observed: Partial<Record<State, ObservedCensus>> = {};
let plain: HarperInstance | undefined;
let scratch: string | undefined;

function census(state: State): ObservedCensus {
  const o = observed[state];
  if (!o) throw new Error(`no ${state} observation`);
  return o;
}

async function stopAll(): Promise<void> {
  const instances = [observed.disabled?.instance, observed.enabled?.instance, plain];
  observed.disabled = undefined;
  observed.enabled = undefined;
  plain = undefined;
  try {
    await stopHarpers(instances);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  }
}

beforeAll(async () => {
  try {
    scratch = mkdtempSync(join(tmpdir(), "flair-census-"));
    for (const state of Object.keys(STATES) as State[]) {
      observed[state] = await observeCensus({
        outDir: join(scratch, `snapshot-${state}`),
        root: REPO,
        bases: MANIFEST.bases,
        serverEnv: { ...STATES[state] },
      });
    }
    // The same application without the observer, for the neutrality check.
    plain = await startHarper({ serverEnv: withProductionAuth({ ...STATES.disabled }) });
    assertDisposableInstance(plain);
    await assertProductionAuth(plain);
  } catch (err) {
    await stopAll();
    throw err;
  }
}, 300_000);

afterAll(async () => {
  await stopAll();
}, 120_000);

describe("registration census", () => {
  test("resource registrations match the expected manifest", () => {
    for (const state of Object.keys(STATES) as State[]) {
      const o = census(state);
      assertNoDifferences(compareRegistrations(o.registrations, MANIFEST, state), `${state}: resource registrations`);
      console.log(`[registration-census] ${state}: ${JSON.stringify(censusCounts(o.registrations, MANIFEST, o.mounts))}`);
    }
  });

  test("HTTP mounts match the expected manifest", () => {
    for (const state of Object.keys(STATES) as State[]) {
      assertNoDifferences(compareMounts(census(state).mounts, MANIFEST.states[state]?.mounts, state), `${state}: HTTP mounts`);
    }
  });

  test("configured inputs resolve to manifest entries", () => {
    const mounts = (Object.keys(STATES) as State[]).map((s) => census(s).mounts);
    for (const state of Object.keys(STATES) as State[]) {
      assertNoDifferences(reconcileInputs(REPO, census(state).registrations, mounts, MANIFEST), `${state}: configured inputs`);
    }
  });

  test("an unavailable registry fails the census with a typed diagnostic", async () => {
    let failure: unknown;
    try {
      const o = await observeCensus({
        outDir: join(scratch!, "snapshot-unavailable"),
        root: REPO,
        bases: MANIFEST.bases,
        serverEnv: { ...STATES.disabled, REGISTRY_CENSUS_FAULT: "no-registry" },
      });
      await stopHarpers([o.instance]);
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(CensusObservationError);
    expect((failure as CensusObservationError).code).toBe("registry-unavailable");
  }, 120_000);

  test("observation does not change representative responses or mounts; the A2A aliases keep their static relationship", async () => {
    const withObserver = census("disabled").instance;
    const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "census-none" } });
    const requests: { method: string; path: string; headers?: Record<string, string>; body?: string }[] = [
      { method: "GET", path: "/AgentCard" },
      { method: "GET", path: "/Memory/" },
      { method: "GET", path: "/.well-known/oauth-protected-resource" },
      { method: "POST", path: "/a2a", headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: rpc },
      { method: "POST", path: "/A2AAdapter", headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: rpc },
      { method: "POST", path: "/a2a", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: rpc },
    ];
    const answer = async (h: HarperInstance, r: (typeof requests)[number]) => {
      const res = await fetch(h.httpURL + r.path, {
        method: r.method,
        headers: r.headers,
        body: r.body,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      const text = (await res.text()).replaceAll(h.httpURL, "<origin>");
      return { status: res.status, type: res.headers.get("content-type"), text };
    };
    for (const r of requests) {
      const a = await answer(withObserver, r);
      const b = await answer(plain!, r);
      expect(a, `${r.method} ${r.path} ${r.headers?.Accept ?? ""}`).toEqual(b);
    }
    const health = async (h: HarperInstance) => {
      const res = await fetch(`${h.httpURL}/Health`, { signal: AbortSignal.timeout(15_000) });
      return { status: res.status, keys: Object.keys((await res.json()) as object).sort() };
    };
    expect(await health(withObserver)).toEqual(await health(plain!));

    // Both A2A aliases answer a JSON-RPC POST sent with the event-stream Accept
    // through the post dispatch, with and without the observer.
    for (const h of [withObserver, plain!]) {
      for (const path of ["/a2a", "/A2AAdapter"]) {
        const res = await answer(h, requests.find((r) => r.path === path && r.headers?.Accept === "text/event-stream")!);
        expect(res.type, `${path} event-stream answer`).toContain("text/event-stream");
        expect(res.text, `${path} answers with a JSON-RPC object`).toContain('"jsonrpc":"2.0"');
      }
    }
    // The observed descriptors keep the own/inherited relationship: the
    // adapter owns the assigned static, the lowercase alias inherits it.
    const regs = census("disabled").registrations;
    expect(memberOwners(regs.A2AAdapter.static, MANIFEST.bases).get("connect")).toBe("A2AAdapter (assigned)");
    expect(memberOwners(regs.a2a.static, MANIFEST.bases).get("connect")).toBe("A2AAdapter (assigned)");
    expect(regs.a2a.static[0]).toBe("a2a");

    expect(await observeMounts(plain!.opsURL, plain!.httpURL, plain!.admin)).toEqual(census("disabled").mounts);
  }, 120_000);
});
