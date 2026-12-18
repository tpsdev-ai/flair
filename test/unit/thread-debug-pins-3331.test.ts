// flair#3331 — each of the six functions that emits a thread-debugger pin is
// called and its emitted value asserted. Removing a pin from one of them reds
// its named test.
import { describe, expect, test } from "bun:test";
import { buildDirectSpawnEnv, buildRepairPlist, closedDirectSpawnEnv } from "../../src/cli.ts";
import {
  buildInitDirectConfig,
  buildInitDirectEnv,
  buildInitDirectLaunch,
  buildInitLaunchdConfig,
  buildInitLaunchdEnvironment,
  initHarperSetConfig,
} from "../../src/lib/init-launch-auth.ts";
import { unescapeXml } from "../../src/lib/xml-escape.ts";

const DIRECT_ENV_OPTS = {
  dataDir: "/tmp/flair-3331",
  modelsDir: "/tmp/flair-3331/models",
  httpPort: 19926,
  opsPort: 19925,
  opsBindHost: "127.0.0.1",
  adminUser: "admin",
};

const INIT_CONFIG = {
  rootPath: "/tmp/flair-3331",
  http: { port: "127.0.0.1:19926", cors: true, corsAccessList: [] },
  operationsApi: { network: { port: "127.0.0.1:19925", cors: true } },
};

/** The HARPER_SET_CONFIG payload from a launchd plist. */
function setConfigOf(plist: string): Record<string, any> {
  const raw = plist.split("<key>HARPER_SET_CONFIG</key><string>")[1].split("</string>")[0];
  return JSON.parse(unescapeXml(raw));
}

describe("thread debugger pins (flair#3331)", () => {
  test("(i) buildDirectSpawnEnv sets THREADS_DEBUG=false", () => {
    expect(buildDirectSpawnEnv(DIRECT_ENV_OPTS).THREADS_DEBUG).toBe("false");
  });

  test("(ii) buildRepairPlist emits threads.debug=false in HARPER_SET_CONFIG", () => {
    const plist = buildRepairPlist("/tmp/flair-3331", {
      http: { port: "127.0.0.1:19926" },
      operationsApi: { network: { port: "127.0.0.1:19925" } },
    });
    expect(setConfigOf(plist).threads?.debug).toBe(false);
  });

  test("(iii) the direct init HARPER_SET_CONFIG carries threads.debug=false", () => {
    const setConfig = buildInitDirectLaunch({ config: buildInitDirectConfig(INIT_CONFIG), env: {} }).setConfig;
    expect(JSON.parse(setConfig).threads?.debug).toBe(false);
  });

  test("(iv) the direct init spawn environment sets THREADS_DEBUG=false", () => {
    expect(buildInitDirectEnv({ PATH: "/bin" }).THREADS_DEBUG).toBe("false");
  });

  test("(v) the launchd init HARPER_SET_CONFIG carries threads.debug=false", () => {
    const setConfig = initHarperSetConfig(buildInitLaunchdConfig(INIT_CONFIG));
    expect(JSON.parse(setConfig).threads?.debug).toBe(false);
  });

  test("(vi) buildInitLaunchdEnvironment sets THREADS_DEBUG=false", () => {
    const env = buildInitLaunchdEnvironment({
      dataDir: "/tmp/flair-3331",
      modelsDir: "/tmp/flair-3331/models",
      setConfig: "{}",
      adminUser: "admin",
      httpPort: "127.0.0.1:19926",
      opsNetworkPort: "127.0.0.1:19925",
      home: "/tmp",
      path: "/bin",
    });
    expect(env.THREADS_DEBUG).toBe("false");
  });
});

describe("closedDirectSpawnEnv (flair#3331 blocker 1)", () => {
  test("removes DEV_MODE in any case and still applies the overrides", () => {
    const env = closedDirectSpawnEnv(
      { PATH: "/bin", DEV_MODE: "true", dev_mode: "1", Dev_Mode: "yes", HARPER_SET_CONFIG: "{}" },
      { PATH: "/bin", THREADS_DEBUG: "false" },
    );
    expect(Object.keys(env).map((key) => key.toUpperCase())).not.toContain("DEV_MODE");
    expect(env.HARPER_SET_CONFIG).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.THREADS_DEBUG).toBe("false");
  });

  test("removes HARPER_DEFAULT_CONFIG, HARPER_CONFIG, and HARPER_SET_CONFIG in any case while keeping other HARPER_* vars (flair#3351)", () => {
    const env = closedDirectSpawnEnv(
      {
        PATH: "/bin",
        harper_default_config: "{}",
        Harper_Config: "{}",
        harper_set_config: "{}",
        Harper_Config_Extra: "keep-me",
        HARPER_SAFE_MODE: "1",
      },
      { PATH: "/bin", THREADS_DEBUG: "false" },
    );
    const upperKeys = Object.keys(env).map((key) => key.toUpperCase());
    expect(upperKeys).not.toContain("HARPER_DEFAULT_CONFIG");
    expect(upperKeys).not.toContain("HARPER_CONFIG");
    expect(upperKeys).not.toContain("HARPER_SET_CONFIG");
    expect(env.Harper_Config_Extra).toBe("keep-me");
    expect(env.HARPER_SAFE_MODE).toBe("1");
  });
});
