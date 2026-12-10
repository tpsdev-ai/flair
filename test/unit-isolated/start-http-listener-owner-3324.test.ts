import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { tempDir } from "../helpers/temp-dir.ts";

const SPAWNED = 4242;
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: () => ({ pid: SPAWNED, unref() {}, exitCode: null, exitCodeSignal: null }),
}));

const { startFlairDirect } = await import("../../src/cli.ts");
const {
  setHttpListenerOwnerReadForTests,
  setHttpListenerOwnerConnectForTests,
} = await import("../../src/lib/http-listener-owner.ts");
const { bindCli: bindServiceCli, register: registerService } = await import("../../src/commands/service.ts");
const cli = await import("../../src/cli.ts");

const savedFetch = globalThis.fetch;
const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const savedHttpBind = process.env.FLAIR_HTTP_BIND;
beforeEach(() => {
  process.env.FLAIR_HTTP_BIND = "127.0.0.1";
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  setHttpListenerOwnerReadForTests(null);
  setHttpListenerOwnerConnectForTests(null);
  if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
  if (savedHttpBind === undefined) delete process.env.FLAIR_HTTP_BIND;
  else process.env.FLAIR_HTTP_BIND = savedHttpBind;
});

function socketsOn(port: number, pid: number) {
  return { kind: "sockets" as const, sockets: [{ port, pid, address: "127.0.0.1", family: 4 as const }] };
}

test("startFlairDirect exits non-zero and names the foreign holder", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19926;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    await expect(startFlairDirect(port, dataDir)).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFlairDirect succeeds when the listener is the spawned pid", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19927;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, SPAWNED));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFlairDirect continues when the owner cannot be verified", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19928;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => ({
    kind: "unavailable",
    reason: "lsof does not exist",
    remedy: "install lsof",
  }));
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("launchd start rejects a foreign holder without a recorded pid", async () => {  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const home = tempDir("launchd");
  const dataDir = join(home, "data");
  const plistDir = join(home, "Library", "LaunchAgents");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(plistDir, { recursive: true });
  const label = "ai.tpsdev.flair.test";
  const plistPath = join(plistDir, `${label}.plist`);
  writeFileSync(plistPath, "<plist></plist>");
  const port = 19929;
  const evidence = {
    dataDirUnsafe: null,
    pidfile: { kind: "absent" as const },
    pidLiveness: null,
    identity: { kind: "none" as const },
    health: { kind: "refused" as const },
  };
  let verifiedPid: number | null | undefined;
  bindServiceCli({
    afterFailedLaunchdAttempt: () => ({ lines: [], directStart: false }),
    assessInstallTree: () => null,
    buildDirectSpawnEnv: () => ({}),
    closedDirectSpawnEnv: () => ({}),
    defaultDataDir: () => dataDir,
    ensureLaunchdServiceLoaded: async () => ({ label, migrated: false }),
    flairPackageDir: () => home,
    gatherDaemonEvidence: async () => evidence,
    gatherDaemonOwnerEvidence: () => ({ pidfile: { kind: "absent" } }),
    guardEngineNotBackwards: () => {},
    harperBinNotFoundMessage: () => "no harper",
    harperSearchRoots: () => [],
    launchdLabel: () => label,
    observeLaunchdLoadability: () => ({ state: "available" }),
    observeLaunchdManagement: () => ({ state: "no-service", detail: "not checked" }),
    probeHealth: async () => ({ kind: "refused" }),
    readyOpsSocketPosture: () => {},
    readLaunchdJobPid: () => 4242,
    recordManagedStartSidecar: async () => ({ recorded: false, pid: null, confirmation: "foreign", detail: "no identity sidecar was written" }),
    resolveHarperBin: () => ({ path: null, searched: [] }),
    resolveHttpBindHost: () => "127.0.0.1",
    resolveHttpPort: () => port,
    resolveLaunchdLabel: () => ({ label, plistPath, isLegacy: false }),
    resolveOpsBindHost: () => "127.0.0.1",
    resolveOpsPort: () => 19930,
    restartFlair: async () => {},
    removeStaleSidecarIfConfirmedDead: () => {},
    stampEngineVersionIfRunning: () => {},
    verifyHttpListenerOwnershipAfterStart: (p: number, d: string, ownPid: number | null) => {
      verifiedPid = ownPid;
      return cli.verifyHttpListenerOwnershipAfterStart(p, d, ownPid);
    },
    waitForHealth: async () => {},
    waitForProcessExit: async () => {},
    writeDaemonSidecar: () => {},
    LEGACY_LAUNCHD_LABEL: "ai.tpsdev.flair.legacy",
    STARTUP_TIMEOUT_MS: 1_000,
  } as never);
  setHttpListenerOwnerReadForTests(() => ({
    kind: "sockets",
    sockets: [{ port, pid: 9999, address: "127.0.0.1", family: 4 }],
  }));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    const program = new Command();
    registerService(program);
    await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
    expect(verifiedPid).toBe(4242);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("init checks its explicit HTTP bind", async () => {  const home = tempDir("init-bind");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19931;
  const bindHost = "192.0.2.10";
  setHttpListenerOwnerConnectForTests(async () => false);
  setHttpListenerOwnerReadForTests(() => ({
    kind: "sockets",
    sockets: [{ port, pid: SPAWNED, address: bindHost, family: 4 }],
  }));
  try {
    // The explicit bind host is the address checked: the socket is own there.
    await expect(cli.verifyHttpListenerOwnershipAfterStart(port, dataDir, SPAWNED, bindHost)).resolves.toBeUndefined();
    // Ignoring it checks the default loopback, where that socket does not listen.
    await expect(cli.verifyHttpListenerOwnershipAfterStart(port, dataDir, SPAWNED)).rejects.toThrow(
      "Nothing is listening",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("start direct names a foreign holder", async () => {
  const home = tempDir("start-direct");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19932;
  const evidence = {
    dataDirUnsafe: null,
    pidfile: { kind: "absent" as const },
    pidLiveness: null,
    identity: { kind: "none" as const },
    health: { kind: "refused" as const },
  };
  bindServiceCli({
    afterFailedLaunchdAttempt: () => ({ lines: [], directStart: false }),
    assessInstallTree: () => null,
    buildDirectSpawnEnv: () => ({}),
    closedDirectSpawnEnv: () => ({}),
    defaultDataDir: () => dataDir,
    ensureLaunchdServiceLoaded: async () => ({ label: "unused", migrated: false }),
    flairPackageDir: () => home,
    gatherDaemonEvidence: async () => evidence,
    gatherDaemonOwnerEvidence: () => ({ pidfile: { kind: "absent" } }),
    guardEngineNotBackwards: () => {},
    harperBinNotFoundMessage: () => "no harper",
    harperSearchRoots: () => [],
    launchdLabel: () => "unused",
    observeLaunchdLoadability: () => ({ state: "available" }),
    observeLaunchdManagement: () => ({ state: "no-service", detail: "not checked" }),
    probeHealth: async () => ({ kind: "refused" }),
    readyOpsSocketPosture: () => {},
    readLaunchdJobPid: () => null,
    recordManagedStartSidecar: async () => ({ recorded: false, pid: null, confirmation: "foreign", detail: "unused" }),
    resolveHarperBin: () => ({ path: "/fake/harper.js", searched: [] }),
    resolveHttpBindHost: () => "127.0.0.1",
    resolveHttpPort: () => port,
    resolveLaunchdLabel: () => ({ label: "unused", plistPath: join(home, "unused.plist"), isLegacy: false }),
    resolveOpsBindHost: () => "127.0.0.1",
    resolveOpsPort: () => 19933,
    restartFlair: async () => {},
    removeStaleSidecarIfConfirmedDead: () => {},
    stampEngineVersionIfRunning: () => {},
    verifyHttpListenerOwnershipAfterStart: (p: number, d: string, ownPid: number | null) =>
      cli.verifyHttpListenerOwnershipAfterStart(p, d, ownPid),
    waitForHealth: async () => {},
    waitForProcessExit: async () => {},
    writeDaemonSidecar: () => {},
    LEGACY_LAUNCHD_LABEL: "ai.tpsdev.flair.legacy",
    STARTUP_TIMEOUT_MS: 1_000,
  } as never);
  setHttpListenerOwnerReadForTests(() => ({
    kind: "sockets",
    sockets: [{ port, pid: 9999, address: "127.0.0.1", family: 4 }],
  }));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    const program = new Command();
    registerService(program);
    await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
