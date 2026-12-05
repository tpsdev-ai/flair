// The S0 production-auth check (test/helpers/production-auth.ts): init's launch
// sites in source, both launches built by the builders those sites call
// (src/lib/init-launch-auth.ts, and the plist buildLaunchdPlist writes), and the
// rule that each launch carries the block in two agreeing copies and no other
// authentication input.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaunchdPlist } from "../../src/cli.ts";
import { INIT_AUTHENTICATION, buildInitDirectLaunch, initHarperSetConfig } from "../../src/lib/init-launch-auth";
import {
  CLI_SOURCE,
  HOSTILE_LAUNCH_ENV,
  INIT_SOURCE,
  PRODUCTION_AUTHENTICATION,
  ProductionAuthError,
  assertLaunchAuthentication,
  authenticationDiffs,
  initLaunchInputs,
  initLaunchSiteFindings,
  launchAuthentication,
  plistEnvironment,
  repoInitAuthentication,
  withProductionAuth,
} from "../helpers/production-auth";
import type { LaunchInputs } from "../helpers/production-auth";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INIT_TEXT = readFileSync(join(REPO, INIT_SOURCE), "utf8");
const CLI_TEXT = readFileSync(join(REPO, CLI_SOURCE), "utf8");

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return "no error";
};

/** `source` with its one occurrence of `anchor` replaced. */
const edit = (source: string, anchor: string, replacement: string): string => {
  expect(source.split(anchor).length).toBe(2);
  return source.replace(anchor, () => replacement);
};

/** This test's own list of variable names that can carry authentication, upper-cased. */
const carriesAuthentication = (name: string): boolean =>
  name.toUpperCase().startsWith("AUTHENTICATION_") || ["HARPER_SET_CONFIG", "HARPER_CONFIG", "HARPER_DEFAULT_CONFIG", "DEV_MODE"].includes(name.toUpperCase());

const directLaunch = (): LaunchInputs => ({ path: "the direct spawn", ...buildInitDirectLaunch({ config: { rootPath: "/tmp/flair-s0" }, env: { KEEP_ME: "kept" } }) });

/** `launch` with its HARPER_SET_CONFIG, in both places, replaced by `setConfig`. */
const withSetConfig = (launch: LaunchInputs, setConfig: string): LaunchInputs => ({ ...launch, setConfig, env: { ...launch.env, HARPER_SET_CONFIG: setConfig } });

/** A JSON.stringify replacer that turns authorizeLocal on: the configuration changes, the environment does not. */
const replacedSetConfig = (setConfig: string): string => JSON.stringify(JSON.parse(setConfig), (key, value) => (key === "authorizeLocal" ? true : value));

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

  test("ProductionAuthError keeps its name", () => {
    expect(new ProductionAuthError("x").name).toBe("ProductionAuthError");
  });
});

describe("the launches init builds", () => {
  test("both launch paths carry the production block, the direct one built from a hostile base environment", () => {
    const launches = initLaunchInputs();
    expect(launches.map((l) => l.path)).toEqual(["the direct spawn", "the launchd service"]);
    expect(assertLaunchAuthentication(launches)).toEqual([
      { path: "the direct spawn", authentication: { authorizeLocal: false, enableSessions: true } },
      { path: "the launchd service", authentication: { authorizeLocal: false, enableSessions: true } },
    ]);
    // The launchd environment is the plist's own EnvironmentVariables dict.
    const launchd = launches[1];
    expect(launchd.env.ROOTPATH).toBe("/tmp/flair-s0");
    expect(launchd.env.HARPER_SET_CONFIG).toBe(launchd.setConfig);
  });

  test("the direct-spawn builder keeps no inherited authentication input and pins the block", () => {
    const direct = buildInitDirectLaunch({
      config: { rootPath: "/tmp/flair-s0", authentication: { authorizeLocal: true, enableSessions: false } },
      env: { KEEP_ME: "kept", ...HOSTILE_LAUNCH_ENV },
    });
    expect(Object.keys(direct.env).filter(carriesAuthentication).sort()).toEqual([
      "AUTHENTICATION_AUTHORIZELOCAL",
      "AUTHENTICATION_ENABLESESSIONS",
      "HARPER_SET_CONFIG",
    ]);
    expect(direct.env.AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    expect(direct.env.AUTHENTICATION_ENABLESESSIONS).toBe("true");
    expect(direct.env.HARPER_SET_CONFIG).toBe(direct.setConfig);
    expect(direct.env.KEEP_ME).toBe("kept");
    expect(JSON.parse(direct.setConfig)).toEqual({ rootPath: "/tmp/flair-s0", authentication: { authorizeLocal: false, enableSessions: true } });
  });

  test("an inherited own __proto__ key stays an own property on a null-prototype launch environment", () => {
    const inherited: Record<string, string | undefined> = Object.create(null);
    Object.defineProperty(inherited, "__proto__", { value: "inherited", enumerable: true, writable: true, configurable: true });
    inherited.AUTHENTICATION_AUTHORIZELOCAL = "true";
    inherited.AUTHENTICATION_UNRELATED = "true";
    inherited.KEEP_ME = "kept";

    const direct = buildInitDirectLaunch({ config: { rootPath: "/tmp/flair-s0" }, env: inherited });

    expect(Object.getPrototypeOf(direct.env)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(direct.env, "__proto__")).toBe(true);
    expect(direct.env["__proto__"]).toBe("inherited");
    expect(direct.env.KEEP_ME).toBe("kept");
    expect(direct.env.AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    expect(direct.env.AUTHENTICATION_UNRELATED).toBeUndefined();
  });

  test("a plist whose environment repeats a key is refused", () => {
    const plist = buildLaunchdPlist({
      label: "ai.example.flair-s0",
      execPath: "/usr/local/bin/node",
      harperBinPath: "/opt/flair-s0/harper.js",
      workingDirectory: "/opt/flair-s0",
      dataDir: "/tmp/flair-s0",
      modelsDir: "/tmp/flair-s0/models",
      setConfig: initHarperSetConfig({}),
      adminUser: "admin",
      httpPort: "127.0.0.1:19926",
      opsNetworkPort: "127.0.0.1:19925",
      passFile: { launcher: "/opt/flair-s0/launcher.sh", adminPassFile: "/tmp/flair-s0/admin-pass", home: "/tmp/flair-s0", path: "/usr/bin:/bin" },
    });
    expect(plistEnvironment(plist).AUTHENTICATION_AUTHORIZELOCAL).toBe("false");
    const repeated = edit(plist, "    <key>PATH</key>", "    <key>AUTHENTICATION_AUTHORIZELOCAL</key><string>true</string>\n    <key>PATH</key>");
    expect(messageOf(() => plistEnvironment(repeated))).toContain("the launchd plist is not readable");
  });
});

describe("the agreement rule", () => {
  test("the unchanged launch carries the block", () => {
    expect(launchAuthentication(directLaunch())).toEqual({ authorizeLocal: false, enableSessions: true });
  });

  test("a configuration-only change with no environment pin fails", () => {
    const launch = directLaunch();
    const changed = withSetConfig(launch, replacedSetConfig(launch.setConfig));
    delete changed.env.AUTHENTICATION_AUTHORIZELOCAL;
    expect(messageOf(() => launchAuthentication(changed))).toContain("authentication.authorizeLocal has no AUTHENTICATION_AUTHORIZELOCAL in the environment");
  });

  test("a configuration of true with an environment pin of false fails", () => {
    const launch = directLaunch();
    const configTrue = withSetConfig(launch, replacedSetConfig(launch.setConfig));
    expect(messageOf(() => launchAuthentication(configTrue))).toContain('AUTHENTICATION_AUTHORIZELOCAL is "false", authentication.authorizeLocal is true');
  });

  test("an environment pin of true with a configuration of false fails", () => {
    const launch = directLaunch();
    const envTrue: LaunchInputs = { ...launch, env: { ...launch.env, AUTHENTICATION_AUTHORIZELOCAL: "true" } };
    expect(messageOf(() => launchAuthentication(envTrue))).toContain('AUTHENTICATION_AUTHORIZELOCAL is "true", authentication.authorizeLocal is false');
  });

  test("an environment HARPER_SET_CONFIG that is not the launch configuration fails", () => {
    const launch = directLaunch();
    const drifted: LaunchInputs = { ...launch, env: { ...launch.env, HARPER_SET_CONFIG: replacedSetConfig(launch.setConfig) } };
    expect(messageOf(() => launchAuthentication(drifted))).toContain("the environment's HARPER_SET_CONFIG is not the launch configuration");
    const missing: LaunchInputs = { ...launch, env: { ...launch.env } };
    delete missing.env.HARPER_SET_CONFIG;
    expect(messageOf(() => launchAuthentication(missing))).toContain("the environment's HARPER_SET_CONFIG is not the launch configuration");
  });

  for (const name of ["authentication_authorizeLocal", "Authentication_EnableSessions", "AUTHENTICATION_CACHETTL", "HARPER_CONFIG", "harper_config", "HARPER_DEFAULT_CONFIG", "harper_set_config", "DEV_MODE", "dev_mode"]) {
    test(`${name} in the environment fails, naming it`, () => {
      const launch = directLaunch();
      const extra: LaunchInputs = { ...launch, env: { ...launch.env, [name]: "true" } };
      expect(messageOf(() => launchAuthentication(extra))).toContain(`the environment also carries ${name}`);
    });
  }

  test("values agree as String(value): null pins as \"null\", and a value of another type is named by the production comparison", () => {
    const launch = directLaunch();
    const withNull = withSetConfig(launch, JSON.stringify({ authentication: { ...INIT_AUTHENTICATION, extra: null } }));
    withNull.env.AUTHENTICATION_EXTRA = "null";
    expect(launchAuthentication(withNull)).toEqual({ authorizeLocal: false, enableSessions: true, extra: null });
    expect(messageOf(() => assertLaunchAuthentication([withNull]))).toContain("authentication.extra: flair init writes (unset), the direct spawn carries null");
    withNull.env.AUTHENTICATION_EXTRA = "";
    expect(messageOf(() => launchAuthentication(withNull))).toContain('AUTHENTICATION_EXTRA is "", authentication.extra is null');

    const asString = withSetConfig(launch, JSON.stringify({ authentication: { authorizeLocal: "false", enableSessions: true } }));
    expect(launchAuthentication(asString)).toEqual({ authorizeLocal: "false", enableSessions: true });
    expect(messageOf(() => assertLaunchAuthentication([asString]))).toContain('authentication.authorizeLocal: flair init writes false, the direct spawn carries "false"');
  });

  test("a configuration that is not JSON, has no block, or holds a non-scalar value fails", () => {
    const launch = directLaunch();
    expect(messageOf(() => launchAuthentication(withSetConfig(launch, "{")))).toContain("HARPER_SET_CONFIG is not JSON");
    expect(messageOf(() => launchAuthentication(withSetConfig(launch, JSON.stringify({ rootPath: "/tmp/x" }))))).toContain("no authentication block");
    const nested = withSetConfig(launch, JSON.stringify({ authentication: { authorizeLocal: { value: false }, enableSessions: true } }));
    expect(messageOf(() => launchAuthentication(nested))).toContain("authentication.authorizeLocal is not a string, number, boolean or null");
  });
});

describe("the launch-site guard", () => {
  test("init's real launch sites pass", () => {
    expect(initLaunchSiteFindings(INIT_TEXT, CLI_TEXT)).toEqual([]);
  });

  test("a direct-spawn site that changes or bypasses the launch environment fails", () => {
    const cases: [string, string, string][] = [
      ["        // models (flair#504 Phase 1): the embedding backend", '        launch.env.AUTHENTICATION_AUTHORIZELOCAL = "true";\n', "launch.env is used other than as a spawn environment"],
      ["        // models (flair#504 Phase 1): the embedding backend", '        Object.assign(launch.env, { DEV_MODE: "true" });\n', "launch.env is used other than as a spawn environment"],
      ['HOME: join(dataDir, "..") };', 'HOME: join(dataDir, ".."), AUTHENTICATION_AUTHORIZELOCAL: "true" };', "a spawn whose environment is not the direct launch environment"],
      ["env: launch.env, detached: true", "env: { ...process.env }, detached: true", "a spawn whose environment is not the direct launch environment"],
    ];
    for (const [anchor, change, finding] of cases) {
      const replacement = change.endsWith("\n") ? change + anchor : change;
      expect(initLaunchSiteFindings(edit(INIT_TEXT, anchor, replacement), CLI_TEXT).join("\n")).toContain(finding);
    }
  });

  test("a launchd site that changes HARPER_SET_CONFIG after initHarperSetConfig fails", () => {
    const initCases: [string, string, string][] = [
      ["              setConfig,\n              port: httpPort,", '              setConfig: setConfig.replace("false", "true"),\n              port: httpPort,', "write.setConfig is not setConfig"],
      ["  return cli.registerInitLaunchdService(...args);", '  return cli.registerInitLaunchdService({ ...args[0], write: { ...args[0].write, setConfig: "{}" } });', "does not pass its arguments unchanged"],
    ];
    for (const [anchor, replacement, finding] of initCases) {
      expect(initLaunchSiteFindings(edit(INIT_TEXT, anchor, replacement), CLI_TEXT).join("\n")).toContain(finding);
    }
    const cliCases: [string, string, string][] = [
      ["    setConfig: opts.setConfig,\n    adminUser: opts.adminUser,\n    httpPort: opts.httpPort,\n    opsNetworkPort: opts.opsNetworkPort,\n    passFile: {\n      launcher: launchdLauncherPath(),",
        '    setConfig: opts.setConfig.replace("false", "true"),\n    adminUser: opts.adminUser,\n    httpPort: opts.httpPort,\n    opsNetworkPort: opts.opsNetworkPort,\n    passFile: {\n      launcher: launchdLauncherPath(),',
        "buildLaunchdPlist's setConfig is not opts.setConfig"],
      ['    const outcome = await writeInitLaunchdPlist(write);\n    if (outcome.kind === "refused") return', '    write.setConfig = "{}";\n    const outcome = await writeInitLaunchdPlist(write);\n    if (outcome.kind === "refused") return',
        "write is used other than as a property read or an argument its callee only reads"],
      ["  const installing = `the plist init would install for ${write.label}`;", '  write.setConfig = "{}";\n  const installing = `the plist init would install for ${write.label}`;',
        "write is used other than as a property read or an argument its callee only reads"],
    ];
    for (const [anchor, replacement, finding] of cliCases) {
      expect(initLaunchSiteFindings(INIT_TEXT, edit(CLI_TEXT, anchor, replacement)).join("\n")).toContain(finding);
    }
  });

  test("repoInitAuthentication checks the launch sites under its repoRoot", () => {
    const root = mkdtempSync(join(tmpdir(), "flair-s0-repo-"));
    try {
      mkdirSync(join(root, "src", "commands"), { recursive: true });
      writeFileSync(join(root, CLI_SOURCE), CLI_TEXT);
      writeFileSync(join(root, INIT_SOURCE), INIT_TEXT);
      expect(repoInitAuthentication(root)).toEqual({ authorizeLocal: false, enableSessions: true });
      writeFileSync(join(root, INIT_SOURCE), edit(INIT_TEXT, "env: launch.env, detached: true", "env: { ...process.env }, detached: true"));
      expect(messageOf(() => repoInitAuthentication(root))).toContain("a spawn whose environment is not the direct launch environment");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
