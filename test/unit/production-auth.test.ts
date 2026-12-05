// The authentication `flair init` launches Harper with is resolved from the
// real launch inputs (configuration + environment), not parsed from source, and
// every launch path pins it so an inherited environment cannot change it
// (test/helpers/production-auth.ts, src/lib/init-launch-auth.ts).
import { afterEach, describe, expect, test } from "bun:test";
import {
  INIT_AUTHENTICATION,
  buildInitDirectLaunch,
  buildInitLaunchdLaunch,
} from "../../src/lib/init-launch-auth";
import {
  PRODUCTION_AUTHENTICATION,
  ProductionAuthError,
  assertEffectiveLaunchAuthentication,
  authenticationDiffs,
  effectiveLaunchAuthentication,
  initLaunchInputs,
  repoInitAuthentication,
  withProductionAuth,
} from "../helpers/production-auth";
import type { LaunchInputs } from "../helpers/production-auth";

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return "no error";
};

const BASE_CONFIG = {
  rootPath: "/tmp/flair-s0",
  http: { port: 9926, cors: true, corsAccessList: [] },
  operationsApi: { network: { port: "127.0.0.1:9925" } },
  mqtt: { network: { port: null, securePort: null }, webSocket: false },
  localStudio: { enabled: false },
};

const launchdInputs = (): LaunchInputs => ({
  path: "the launchd service",
  ...buildInitLaunchdLaunch({
    config: BASE_CONFIG,
    dataDir: "/tmp/flair-s0",
    modelsDir: "/tmp/flair-s0/models",
    adminUser: "admin",
    httpPort: 9926,
    opsNetworkPort: "127.0.0.1:9925",
    home: "/tmp/flair-s0-home",
    path: "/usr/bin:/bin",
  }),
});

afterEach(() => {
  delete process.env.AUTHENTICATION_AUTHORIZELOCAL;
  delete process.env.AUTHENTICATION_ENABLESESSIONS;
  delete process.env.AUTHENTICATION_UNRELATED;
  delete process.env.DEV_MODE;
});

describe("production authentication", () => {
  test("the layered block is exactly the block flair init pins", () => {
    expect(authenticationDiffs(repoInitAuthentication(), PRODUCTION_AUTHENTICATION, "the layered block sets", true)).toEqual([]);
    expect(PRODUCTION_AUTHENTICATION).toEqual({ authorizeLocal: false, enableSessions: true });
    expect(INIT_AUTHENTICATION).toEqual(PRODUCTION_AUTHENTICATION);
  });

  test("the serverEnv carries the block and removes ambient overrides", () => {
    const env = withProductionAuth({ FLAIR_MCP_OAUTH: "true" });
    expect(JSON.parse(env.HARPER_SET_CONFIG!)).toEqual({ authentication: { authorizeLocal: false, enableSessions: true } });
    expect(env.FLAIR_MCP_OAUTH).toBe("true");
    for (const name of ["AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS", "DEV_MODE"]) {
      expect(Object.prototype.hasOwnProperty.call(env, name)).toBe(true);
      expect(env[name]).toBeUndefined();
    }
    expect(messageOf(() => withProductionAuth({ HARPER_SET_CONFIG: "{}" }))).toContain("already sets HARPER_SET_CONFIG");
  });

  test("a differing key is named, for the layered block and for a running instance", () => {
    const init = { authorizeLocal: false, enableSessions: true };
    expect(authenticationDiffs(init, { authorizeLocal: true, enableSessions: true }, "the layered block sets", true)).toEqual([
      "authentication.authorizeLocal: flair init writes false, the layered block sets true",
    ]);
    expect(authenticationDiffs(init, { enableSessions: true, cacheTTL: 30000 }, "the running instance has", false)).toEqual([
      "authentication.authorizeLocal: flair init writes false, the running instance has (unset)",
    ]);
    expect(authenticationDiffs(init, { ...init, extra: 1 }, "the layered block sets", true)).toEqual([
      "authentication.extra: flair init writes (unset), the layered block sets 1",
    ]);
  });

  // (a) The check passes on the unchanged launch inputs and reports what it resolved.
  test("the check passes on both unchanged launch paths and reports the effective values", () => {
    const launches = initLaunchInputs();
    expect(launches.map((l) => l.path)).toEqual(["the direct spawn", "the launchd service"]);
    expect(effectiveLaunchAuthentication(launches)).toEqual([
      { path: "the direct spawn", authentication: { authorizeLocal: false, enableSessions: true } },
      { path: "the launchd service", authentication: { authorizeLocal: false, enableSessions: true } },
    ]);
    expect(assertEffectiveLaunchAuthentication(launches)).toEqual(effectiveLaunchAuthentication(launches));
  });

  // (b) One case per mutation A, B, C, injected into the launch inputs.
  test("A: an AUTHENTICATION_AUTHORIZELOCAL in the launch environment is caught", () => {
    for (const launch of initLaunchInputs()) {
      const mutated: LaunchInputs = { ...launch, env: { ...launch.env, AUTHENTICATION_AUTHORIZELOCAL: "true" } };
      const message = messageOf(() => assertEffectiveLaunchAuthentication([mutated]));
      expect(message).toContain(launch.path);
      expect(message).toContain("authentication.authorizeLocal");
      expect(message).toContain("true");
      expect(PRODUCTION_AUTHENTICATION.authorizeLocal).toBe(false);
    }
  });

  test("B: a computed authentication property is caught on the direct spawn", () => {
    // The literal production entry stays false; a computed/spread block that
    // resolves to true is what the launch inputs carry (injected through the
    // builder's authentication input, not by editing source).
    const mutated: LaunchInputs = {
      path: "the direct spawn",
      ...buildInitDirectLaunch({ config: BASE_CONFIG, env: {}, authentication: { authorizeLocal: true, enableSessions: true } }),
    };
    const message = messageOf(() => assertEffectiveLaunchAuthentication([mutated]));
    expect(message).toContain("the direct spawn");
    expect(message).toContain("authentication.authorizeLocal");
    expect(message).toContain("true");
    expect(PRODUCTION_AUTHENTICATION.authorizeLocal).toBe(false);
  });

  test("C: a JSON.stringify replacer is caught on the launchd service", () => {
    // The replacer's authorizeLocal:true is what the launch inputs carry.
    const mutated: LaunchInputs = {
      path: "the launchd service",
      ...buildInitLaunchdLaunch({
        config: BASE_CONFIG,
        dataDir: "/tmp/flair-s0",
        modelsDir: "/tmp/flair-s0/models",
        adminUser: "admin",
        httpPort: 9926,
        opsNetworkPort: "127.0.0.1:9925",
        home: "/tmp/flair-s0-home",
        path: "/usr/bin:/bin",
        authentication: { authorizeLocal: true, enableSessions: true },
      }),
    };
    const message = messageOf(() => assertEffectiveLaunchAuthentication([mutated]));
    expect(message).toContain("the launchd service");
    expect(message).toContain("authentication.authorizeLocal");
    expect(message).toContain("true");
  });

  // (c) An inherited AUTHENTICATION_* variable does not reach either launch environment.
  test("an inherited AUTHENTICATION_AUTHORIZELOCAL does not reach either launch environment", () => {
    process.env.AUTHENTICATION_AUTHORIZELOCAL = "true";
    process.env.AUTHENTICATION_ENABLESESSIONS = "false";
    process.env.AUTHENTICATION_UNRELATED = "true";
    process.env.DEV_MODE = "true";

    const direct = buildInitDirectLaunch({ config: BASE_CONFIG, env: process.env });
    expect(direct.env.AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    expect(direct.env.AUTHENTICATION_ENABLESESSIONS).toBe("true");
    expect(direct.env.AUTHENTICATION_UNRELATED).toBeUndefined();
    expect(Object.keys(direct.env).filter((name) => name.startsWith("AUTHENTICATION_")).sort()).toEqual([
      "AUTHENTICATION_AUTHORIZELOCAL",
      "AUTHENTICATION_ENABLESESSIONS",
    ]);

    const launchd = launchdInputs();
    expect(launchd.env.AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    expect(launchd.env.AUTHENTICATION_ENABLESESSIONS).toBe("true");
    expect(launchd.env.AUTHENTICATION_UNRELATED).toBeUndefined();
    expect(Object.keys(launchd.env).filter((name) => name.startsWith("AUTHENTICATION_")).sort()).toEqual([
      "AUTHENTICATION_AUTHORIZELOCAL",
      "AUTHENTICATION_ENABLESESSIONS",
    ]);

    // The inherited value never reaches the launch, so the effective value stays false.
    expect(effectiveLaunchAuthentication([
      { path: "the direct spawn", setConfig: direct.setConfig, env: direct.env },
      launchd,
    ]).map((r) => r.authentication.authorizeLocal)).toEqual([false, false]);
  });

  // (c2) An inherited environment carrying an own __proto__ key survives on a
  // null-prototype record, while AUTHENTICATION_* is still dropped and pinned.
  test("an inherited own __proto__ key stays an own property on a null-prototype launch environment", () => {
    const inherited: Record<string, string | undefined> = Object.create(null);
    Object.defineProperty(inherited, "__proto__", { value: "inherited", enumerable: true, writable: true, configurable: true });
    inherited.AUTHENTICATION_AUTHORIZELOCAL = "true";
    inherited.AUTHENTICATION_ENABLESESSIONS = "false";
    inherited.AUTHENTICATION_UNRELATED = "true";
    inherited.KEEP_ME = "kept";

    const direct = buildInitDirectLaunch({ config: BASE_CONFIG, env: inherited });

    expect(Object.getPrototypeOf(direct.env)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(direct.env, "__proto__")).toBe(true);
    expect(direct.env["__proto__"]).toBe("inherited");
    expect(direct.env.KEEP_ME).toBe("kept");
    expect(direct.env.AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    expect(direct.env.AUTHENTICATION_ENABLESESSIONS).toBe("true");
    expect(direct.env.AUTHENTICATION_UNRELATED).toBeUndefined();
    expect(Object.keys(direct.env).filter((name) => name.startsWith("AUTHENTICATION_")).sort()).toEqual([
      "AUTHENTICATION_AUTHORIZELOCAL",
      "AUTHENTICATION_ENABLESESSIONS",
    ]);
  });

  // (d) An unresolvable value fails, never passes.
  test("an unresolvable value fails the check", () => {
    const launch = initLaunchInputs()[0];
    const nonBoolean: LaunchInputs = { ...launch, env: { ...launch.env, AUTHENTICATION_AUTHORIZELOCAL: "yes" } };
    expect(messageOf(() => assertEffectiveLaunchAuthentication([nonBoolean]))).toContain("not a boolean");

    const missingBlock: LaunchInputs = { ...launch, setConfig: JSON.stringify({ rootPath: "/tmp/x" }) };
    expect(messageOf(() => assertEffectiveLaunchAuthentication([missingBlock]))).toContain("no authentication block");

    const wrongType: LaunchInputs = {
      ...launch,
      env: {},
      setConfig: JSON.stringify({ authentication: { authorizeLocal: "false", enableSessions: true } }),
    };
    expect(messageOf(() => assertEffectiveLaunchAuthentication([wrongType]))).toContain("authentication.authorizeLocal");
  });

  test("ProductionAuthError keeps its name", () => {
    expect(new ProductionAuthError("x").name).toBe("ProductionAuthError");
  });
});
