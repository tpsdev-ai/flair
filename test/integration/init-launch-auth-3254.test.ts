// flair init's direct-spawn launch inputs on a real Harper (#3254): built from a
// hostile base environment, the launch starts Harper with the pinned
// authentication, and a credential-less loopback operations call is refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildInitDirectLaunch } from "../../src/lib/init-launch-auth";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { runningAuthentication } from "../helpers/production-auth";

/** An authentication value only the hostile HARPER_CONFIG carries: it is outside the pinned block. */
const HOSTILE_CACHE_TTL = 4321;

const HOSTILE_BASE_ENV: Readonly<Record<string, string>> = Object.freeze({
  AUTHENTICATION_AUTHORIZELOCAL: "true",
  authentication_authorizeLocal: "true",
  AUTHENTICATION_ENABLESESSIONS: "false",
  HARPER_CONFIG: JSON.stringify({ authentication: { authorizeLocal: true, cacheTTL: HOSTILE_CACHE_TTL } }),
  DEV_MODE: "true",
});

let harper: HarperInstance | undefined;

beforeAll(async () => {
  const launch = buildInitDirectLaunch({ config: {}, env: { ...process.env, ...HOSTILE_BASE_ENV } });
  // The configuration names no port or path, so the instance binds the harness's own ports and data dir.
  expect(Object.keys(JSON.parse(launch.setConfig))).toEqual(["authentication"]);
  // The serverEnv is the builder's environment, and removes each inherited variable the builder dropped.
  const serverEnv: Record<string, string | undefined> = { ...launch.env };
  for (const name of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(launch.env, name)) serverEnv[name] = undefined;
  }
  harper = await startHarper({ serverEnv });
  for (const url of [harper.httpURL, harper.opsURL]) {
    expect(new URL(url).hostname).toBe("127.0.0.1");
    expect(["9925", "9926"]).not.toContain(new URL(url).port);
  }
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, 60_000);

describe("init's direct launch on a real Harper, from a hostile base environment", () => {
  test("the running instance has the pinned authentication values and not the hostile cacheTTL", async () => {
    const authentication = await runningAuthentication(harper!);
    expect(authentication.authorizeLocal).toBe(false);
    expect(authentication.enableSessions).toBe(true);
    expect(authentication.cacheTTL).not.toBe(HOSTILE_CACHE_TTL);
  }, 60_000);

  test("a credential-less loopback operations call is refused", async () => {
    const res = await fetch(harper!.opsURL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "describe_all" }),
      signal: AbortSignal.timeout(30_000),
    });
    await res.text();
    expect(res.status).toBe(401);
  }, 60_000);
});
