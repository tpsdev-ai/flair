// The S0 production-auth check (test/helpers/production-auth.ts): init's launch
// sites in source, the launch inputs init newly generates (the direct-spawn
// environment from src/lib/init-launch-auth.ts, and a newly written plist, from
// buildLaunchdPlist and from the real writer), and the rule that each carries
// the block in two agreeing copies and no other authentication input. An
// already-adopted plist keeps its environment entries, and the launchd service
// environment is not covered; both are deferred.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaunchdPlist, writeInitLaunchdPlist } from "../../src/cli.ts";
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
  repoLaunchSiteFindings,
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

/** The statements of `cases` whose edited source initLaunchSiteFindings does not flag with the case's finding. */
const unflagged = (cases: [string, (init: string, cli: string) => [string, string], string][]): string[] =>
  cases.filter(([, change, finding]) => !initLaunchSiteFindings(...change(INIT_TEXT, CLI_TEXT)).join("\n").includes(finding)).map(([label]) => label);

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

  test("an exact-case HARPER_SET_CONFIG in the base environment keeps its position", () => {
    const direct = buildInitDirectLaunch({
      config: { rootPath: "/tmp/flair-s0" },
      env: { BEFORE: "before", HARPER_SET_CONFIG: "{}", AFTER: "after" },
    });
    expect(Object.keys(direct.env)).toEqual(["BEFORE", "HARPER_SET_CONFIG", "AFTER", "AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS"]);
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

  test("the plist file the real writer writes carries the block and no other authentication input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flair-s0-plist-"));
    try {
      const setConfig = initHarperSetConfig({ rootPath: "/tmp/flair-s0" });
      const plistPath = join(dir, "ai.example.flair-s0.plist");
      const result = await writeInitLaunchdPlist({
        dataDir: "/tmp/flair-s0",
        plistPath,
        label: "ai.example.flair-s0",
        adminPass: "placeholder-admin-pass",
        adminUser: "admin",
        modelsDir: "/tmp/flair-s0/models",
        execPath: "/usr/local/bin/node",
        harperBinPath: "/opt/flair-s0/harper.js",
        workingDirectory: "/opt/flair-s0",
        httpPort: "127.0.0.1:19926",
        opsNetworkPort: "127.0.0.1:19925",
        setConfig,
        port: 19926,
        adminPassPath: join(dir, "admin-pass"),
        liveInstance: false,
      });
      expect(result).toEqual({ kind: "written", plistPath });
      const env = plistEnvironment(readFileSync(plistPath, "utf8"));
      expect(Object.keys(env).filter(carriesAuthentication).sort()).toEqual(["AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS", "HARPER_SET_CONFIG"]);
      expect(env.HARPER_SET_CONFIG).toBe(setConfig);
      expect(assertLaunchAuthentication([{ path: "the written plist", setConfig, env }])).toEqual([
        { path: "the written plist", authentication: { authorizeLocal: false, enableSessions: true } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test("the real MCP smoke call passes; the listed launch-binding forms are refused", () => {
    const append = (code: string): string => `${INIT_TEXT}\n${code}\n`;
    const refused = (code: string, finding: string): boolean =>
      initLaunchSiteFindings(append(code), CLI_TEXT).join("\n").includes(finding);
    const cases: [string, string, string][] = [
      // Rule A/B/C: a launch binding used other than as a direct three-argument callee.
      ["a const alias (two links)", 'const first = spawn;\nconst second = first;\nsecond(process.execPath, ["run", "."], { env: { ...process.env } });', "bound to a variable alias"],
      ["a const alias (five links)", 'const a = spawn;\nconst b = a;\nconst c = b;\nconst d = c;\nconst e = d;\ne(process.execPath, ["run", "."], { env: { ...process.env } });', "bound to a variable alias"],
      ["a parenthesized callee", '(spawn)(process.execPath, ["run", "."], { env: { ...process.env } });', "parenthesized or asserted named import callee"],
      ["a .call callee with a fourth argument", 'spawn.call(null, process.execPath, ["run", "."], { cwd: ".", detached: true, stdio: "ignore" }, { env: { ...process.env } });', "named import invoked through .call"],
      ["an .apply callee", 'spawn.apply(null, [process.execPath, ["run", "."], { env: { ...process.env } }]);', "named import invoked through .apply"],
      ["a direct call with a fourth argument", 'spawn(process.execPath, ["run", "."], { cwd: ".", detached: true, stdio: "ignore" }, { env: { ...process.env } });', "named import launch with 4 arguments, not three"],
      ["a non-literal argument 1", 'spawn(process.execPath, launchArgs, { env: { ...process.env } });', "named import launch whose argument 1 is not an array literal"],
      ["a non-literal argument 2", 'spawn(process.execPath, ["run", "."], launchOptions);', "named import launch whose argument 2 is not an object literal"],
      ["a top-level spread in the options", 'spawn(process.execPath, ["run", "."], { ...launchOptions, env: { ...process.env } });', "named import launch whose options carry a top-level spread"],
      ["a property access", "void spawn.name;", "named import property or element access"],
      ["passed as an argument", "const useLater = (fn: unknown): unknown => fn;\nvoid useLater(spawn);", "named import passed as an argument"],
      // Rule A/B/C: other declarations and names.
      ["a namespace import element access", 'import * as cpNamespace from "node:child_process";\ncpNamespace["spawn"](process.execPath, ["run", "."], { env: { ...process.env } });', "namespace import property or element access"],
      ["a parenthesized global Bun property access", 'const f = (Bun).spawn;\nf(process.execPath, ["run", "."], { env: { ...process.env } });', "parenthesized or asserted global Bun property or element access"],
      ["a global Bun alias", 'const b = Bun;\nb.spawn({ cmd: ["npx", "-y", "other-server"], env: { ...process.env } });', "global Bun bound to a variable alias"],
      ["a child_process default import", 'import cpDefault from "node:child_process";\nvoid cpDefault;', "a child_process default import is not a launch function the guard accepts"],
      // Rule D: require/import, whatever the argument.
      ["a require with a parenthesized argument", 'const { spawn: requiredSpawn } = require(("node:child_process"));\nrequiredSpawn(process.execPath, ["run", "."], { env: { ...process.env } });', "a require(...) call in init.ts"],
      ["a require with a variable argument", 'const moduleName = "node:child_process";\nrequire(moduleName);', "a require(...) call in init.ts"],
      ["a plain require", 'require("node:child_process");', "a require(...) call in init.ts"],
      ["a dynamic import", 'const loaded = import("node:child_process");', "a dynamic import in init.ts"],
      // An unresolved name that looks like a child_process launch.
      ["an unknown launch-like name", 'exec("some command");', "is not a declared launch binding"],
    ];
    const missing = cases.filter(([, code, finding]) => !refused(code, finding)).map(([label]) => label);
    expect(missing).toEqual([]);
    expect(initLaunchSiteFindings(INIT_TEXT, CLI_TEXT)).toEqual([]);
  });

  test("the exact MCP smoke call is required, and the two named env properties may be reordered", () => {
    const smoke = [
      '          const mcpProc = spawn("npx", ["-y", mcpServerSpec()], {',
      '            env: { ...process.env, FLAIR_AGENT_ID: agentId, FLAIR_URL: httpUrl },',
      '            stdio: ["pipe", "pipe", "pipe"],',
      '          });',
    ].join("\n");
    const findings = (init: string): string => initLaunchSiteFindings(init, CLI_TEXT).join("\n");
    expect(findings(edit(INIT_TEXT, smoke, "          const mcpProc = undefined as never;"))).toContain('the MCP smoke call (spawn("npx", ...)) occurs 0 times, not once');
    expect(findings(edit(INIT_TEXT, 'const mcpProc = spawn("npx"', 'const mcpProc = (spawn)("npx"'))).toContain("parenthesized or asserted named import callee");
    expect(findings(edit(INIT_TEXT, 'const mcpProc = spawn("npx"', 'const smokeAlias = spawn;\n          const mcpProc = smokeAlias("npx"'))).toContain("bound to a variable alias");
    expect(findings(edit(INIT_TEXT, 'spawn("npx", ["-y", mcpServerSpec()], {', 'spawn("npx", ["-y", "other-server"], {'))).toContain("the MCP smoke call's arguments or environment changed");
    expect(findings(edit(INIT_TEXT, 'stdio: ["pipe", "pipe", "pipe"],', 'stdio: "inherit",'))).toContain("the MCP smoke call's arguments or environment changed");
    const reordered = edit(INIT_TEXT, "env: { ...process.env, FLAIR_AGENT_ID: agentId, FLAIR_URL: httpUrl },", "env: { ...process.env, FLAIR_URL: httpUrl, FLAIR_AGENT_ID: agentId },");
    expect(initLaunchSiteFindings(reordered, CLI_TEXT)).toEqual([]);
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

  test("each listed change between buildLaunchdPlist and the plist write fails", () => {
    const written = "  writeFileAtomic(opts.plistPath, plist, 0o644);";
    const finding = "buildLaunchdPlist's result is not a const written unchanged by writeFileAtomic(opts.plistPath, ...)";
    const writes = (label: string, replacement: string): [string, (init: string, cli: string) => [string, string], string] =>
      [label, (init, cli) => [init, edit(cli, written, replacement)], finding];
    expect(unflagged([
      writes("replace", '  writeFileAtomic(opts.plistPath, plist.replace("<string>false</string>", "<string>true</string>"), 0o644);'),
      writes("spread", '  writeFileAtomic(opts.plistPath, [...plist].join(""), 0o644);'),
      writes("string edit", '  writeFileAtomic(opts.plistPath, plist + "\\n", 0o644);'),
      writes("another path", "  writeFileAtomic(`${opts.plistPath}.new`, plist, 0o644);"),
      ["reassignment", (init, cli) => [init, edit(edit(cli, written, '  plist = plist.replace("<string>false</string>", "<string>true</string>");\n' + written),
        "  const plist = buildLaunchdPlist({", "  let plist = buildLaunchdPlist({")], finding],
    ])).toEqual([]);
  });

  test("an assignment to write.setConfig or opts.setConfig fails in each listed target position, and a read does not", () => {
    const registerSite = '    const outcome = await writeInitLaunchdPlist(write);\n    if (outcome.kind === "refused") return';
    const writerSite = "  const prove = deps.prove ?? proveAdminPassAgainstInstance;";
    const before = (site: string, statement: string): [string, (init: string, cli: string) => [string, string], string] => [
      statement,
      (init, cli) => [init, edit(cli, site, `${site.match(/^ */)![0]}${statement}\n${site}`)],
      site === registerSite ? "write is used other than as a property read or an argument its callee only reads" : "writeInitLaunchdPlist uses opts other than to read its properties",
    ];
    expect(unflagged([
      before(registerSite, '(write.setConfig) = "{}";'),
      before(registerSite, '({ setConfig: write.setConfig } = { setConfig: "{}" });'),
      before(writerSite, '[opts.setConfig] = ["{}"];'),
      before(registerSite, 'for (write.setConfig of ["{}"]) {}'),
      before(registerSite, 'write.setConfig ??= "{}";'),
      before(registerSite, '(write as any).setConfig = "{}";'),
      before(writerSite, '(opts.setConfig as string) = "{}";'),
      before(writerSite, '(<string>opts.setConfig) = "{}";'),
      before(writerSite, 'opts.setConfig! = "{}";'),
      before(writerSite, '(opts.setConfig satisfies string) = "{}";'),
      before(writerSite, '({ ...opts.setConfig } = {});'),
      before(writerSite, '[...opts.setConfig] = [];'),
      before(writerSite, 'for (opts.setConfig in {}) {}'),
      before(writerSite, 'delete (opts.setConfig);'),
      before(registerSite, "(write.port)++;"),
      before(registerSite, "++write.port;"),
      before(writerSite, "--(opts.port);"),
    ])).toEqual([]);
    expect(initLaunchSiteFindings(INIT_TEXT, edit(CLI_TEXT, registerSite, `    const read = write.setConfig;\n${registerSite}`))).toEqual([]);
    expect(initLaunchSiteFindings(INIT_TEXT, edit(CLI_TEXT, writerSite, `  const read = { setConfig: (opts.setConfig as string) };\n${writerSite}`))).toEqual([]);
  });

  test("an object member the guard reads fails when a computed name, a later spread or a duplicate can override it", () => {
    const spawnSite = "env: launch.env, detached: true";
    const spawnFinding = "a spawn whose environment is not the direct launch environment";
    const writeSite = "              setConfig,\n              port: httpPort,";
    const plistSite = "    setConfig: opts.setConfig,\n    adminUser: opts.adminUser,\n    httpPort: opts.httpPort,\n    opsNetworkPort: opts.opsNetworkPort,\n    passFile: {\n      launcher: launchdLauncherPath(),";
    const initCase = (label: string, site: string, replacement: string, finding: string): [string, (init: string, cli: string) => [string, string], string] =>
      [label, (init, cli) => [edit(init, site, replacement), cli], finding];
    const cliCase = (label: string, replacement: string): [string, (init: string, cli: string) => [string, string], string] =>
      [label, (init, cli) => [init, edit(cli, plistSite, replacement)], "buildLaunchdPlist's setConfig is not opts.setConfig"];
    expect(unflagged([
      initCase("spawn env, computed", spawnSite, 'env: launch.env, ["env"]: undefined, detached: true', spawnFinding),
      initCase("spawn env, later spread", spawnSite, "env: launch.env, ...spawnOverrides, detached: true", "options carry a top-level spread"),
      initCase("spawn env, duplicate", spawnSite, "env: launch.env, env: process.env, detached: true", spawnFinding),
      initCase("write.setConfig, duplicate", writeSite, '              setConfig,\n              setConfig: "{}",\n              port: httpPort,', "write.setConfig is not setConfig"),
      initCase("write.setConfig, computed", writeSite, '              setConfig,\n              ["setConfig"]: "{}",\n              port: httpPort,', "write.setConfig is not setConfig"),
      cliCase("plist setConfig, duplicate", plistSite.replace("    adminUser:", '    setConfig: "{}",\n    adminUser:')),
      cliCase("plist setConfig, later spread", plistSite.replace("    adminUser:", "    ...plistOverrides,\n    adminUser:")),
    ])).toEqual([]);
    // The allowlist accepts no top-level spread in a launch call's options, before the env member or after it.
    expect(initLaunchSiteFindings(edit(INIT_TEXT, spawnSite, "...spawnDefaults, env: launch.env, detached: true"), CLI_TEXT).join("\n")).toContain("options carry a top-level spread");
  });

  test("a builder name declared other than by its import, or by cli.ts's own declaration, fails", () => {
    const initImport = 'import { buildInitDirectLaunch, initHarperSetConfig } from "../lib/init-launch-auth.js";';
    const appended = (label: string, file: "init" | "cli", code: string, name: string, binder: string): [string, (init: string, cli: string) => [string, string], string] =>
      [label, (init, cli) => (file === "init" ? [`${init}\n${code}\n`, cli] : [init, `${cli}\n${code}\n`]), `${name} is not declared only by ${binder}`];
    const direct = (label: string, code: string) => appended(label, "init", code, "buildInitDirectLaunch", "its import from ../lib/init-launch-auth.js");
    const plist = (label: string, code: string) => appended(label, "cli", code, "buildLaunchdPlist", "its one top-level function declaration");
    expect(unflagged([
      direct("local function", "function shadow() { function buildInitDirectLaunch() {} }"),
      appended("local const", "init", "function shadow() { const initHarperSetConfig = (config: object) => JSON.stringify(config); }", "initHarperSetConfig", "its import from ../lib/init-launch-auth.js"),
      direct("function expression", "const shadow = function buildInitDirectLaunch() {};"),
      direct("class", "function shadow() { class buildInitDirectLaunch {} }"),
      direct("class expression", "const shadow = class buildInitDirectLaunch {};"),
      direct("parameter", "function shadow(buildInitDirectLaunch: unknown) {}"),
      direct("binding element", "function shadow({ buildInitDirectLaunch }: any) {}"),
      direct("default import", 'import buildInitDirectLaunch from "./other.js";'),
      direct("namespace import", 'import * as buildInitDirectLaunch from "./other.js";'),
      direct("import-equals", 'import buildInitDirectLaunch = require("./other.js");'),
      direct("enum", "enum buildInitDirectLaunch {}"),
      direct("namespace", "namespace buildInitDirectLaunch {}"),
      ["import from another module", (init, cli) => [edit(init, initImport, initImport.replace("../lib/init-launch-auth.js", "../lib/other.js")), cli], "buildInitDirectLaunch is not declared only by its import from ../lib/init-launch-auth.js"],
      ["aliased import", (init, cli) => [edit(init, initImport, 'import { other as buildInitDirectLaunch, initHarperSetConfig } from "../lib/init-launch-auth.js";'), cli], "buildInitDirectLaunch is not declared only by its import from ../lib/init-launch-auth.js"],
      appended("cli.ts local const", "cli", "function shadow() { const buildInitLaunchdEnvironment = () => ({}); }", "buildInitLaunchdEnvironment", "its import from ./lib/init-launch-auth.js"),
      plist("cli.ts parameter", "function shadow(buildLaunchdPlist: unknown) {}"),
      ["cli.ts const in place of the declaration", (init, cli) => [init, edit(cli, "export function buildLaunchdPlist(opts: LaunchdPlistOptions): string {", "export const buildLaunchdPlist = function (opts: LaunchdPlistOptions): string {")], "buildLaunchdPlist is not declared only by its one top-level function declaration"],
    ])).toEqual([]);
  });

  test("the launch-site check reads its repoRoot, and the authentication block refuses another checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "flair-s0-repo-"));
    try {
      mkdirSync(join(root, "src", "commands"), { recursive: true });
      writeFileSync(join(root, CLI_SOURCE), CLI_TEXT);
      writeFileSync(join(root, INIT_SOURCE), INIT_TEXT);
      expect(repoLaunchSiteFindings(root)).toEqual([]);
      expect(messageOf(() => repoInitAuthentication(root))).toContain(`so it cannot check ${root}`);
      writeFileSync(join(root, INIT_SOURCE), edit(INIT_TEXT, "env: launch.env, detached: true", "env: { ...process.env }, detached: true"));
      expect(repoLaunchSiteFindings(root).join("\n")).toContain("a spawn whose environment is not the direct launch environment");
      expect(repoInitAuthentication(REPO)).toEqual({ authorizeLocal: false, enableSessions: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
