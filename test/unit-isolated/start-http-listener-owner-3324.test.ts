import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as childProcess from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { tempDir } from "../helpers/temp-dir.ts";

const SPAWNED = 4242;
/** The mocked spawn pid; a test may replace it with a pid whose birth is readable. */
const spawnState = { pid: SPAWNED, exitCode: null as number | null, signalCode: null as string | null };
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: () => ({
    pid: spawnState.pid,
    unref() {},
    get exitCode() { return spawnState.exitCode; },
    get signalCode() { return spawnState.signalCode; },
  }),
}));

// The real publication is loaded under a query-string specifier so the mock
// registered at the import specifier can delegate to it. `throwOnCall` lets a
// test replace the final publication with a throw without touching the first.
const publishState = { throwOnCall: 0, injected: undefined as unknown };
const realSidecarSpecifier: string = "../../src/lib/daemon-sidecar.ts?real";
const realSidecar = (await import(realSidecarSpecifier)) as typeof import("../../src/lib/daemon-sidecar.ts");
const publicationMock = mock((...args: Parameters<typeof realSidecar.publishDaemonSidecar>) => {
  if (publishState.throwOnCall > 0 && publicationMock.mock.calls.length === publishState.throwOnCall) {
    try {
      throw new Error("fixture publication failure");
    } catch (injected) {
      publishState.injected = injected;
      throw injected;
    }
  }
  return realSidecar.publishDaemonSidecar(...args);
});
mock.module("../../src/lib/daemon-sidecar.ts", () => ({
  ...realSidecar,
  publishDaemonSidecar: publicationMock,
}));

const { startFlairDirect, restartFlair } = await import("../../src/cli.ts");
const {
  HttpListenerOwnershipError,
  probeHttpEndpoint,
  setHttpListenerOwnerReadForTests,
  setHttpListenerOwnerConnectForTests,
} = await import("../../src/lib/http-listener-owner.ts");
const { skillSeedPendingPath } = await import("../../src/lib/skill-seed-pending.ts");
const { bindCli: bindServiceCli, register: registerService } = await import("../../src/commands/service.ts");
const cli = await import("../../src/cli.ts");

const savedFetch = globalThis.fetch;
const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const savedHttpBind = process.env.FLAIR_HTTP_BIND;
beforeEach(() => {
  process.env.FLAIR_HTTP_BIND = "127.0.0.1";
});
afterEach(() => {
  spawnState.pid = SPAWNED;
  spawnState.exitCode = null;
  spawnState.signalCode = null;
  publicationMock.mockClear();
  publishState.throwOnCall = 0;
  publishState.injected = undefined;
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

type ProbeConnect = NonNullable<Parameters<typeof probeHttpEndpoint>[3]>;

/** A connect seam whose stub socket drives the real probe handlers. */
function stubConnect(
  behavior: (emit: { timeout: () => void }) => void,
): ProbeConnect {
  return ((_options: { host: string; port: number; family: number }) => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const socket = {
      setTimeout(_ms: number, callback: () => void) { handlers.timeout = callback; },
      once(event: string, callback: (...args: any[]) => void) { handlers[event] = callback; },
      destroy() {},
    };
    queueMicrotask(() => behavior({ timeout: () => handlers.timeout?.() }));
    return socket;
  }) as unknown as ProbeConnect;
}

test("startFlairDirect rejects with an ownership error naming the foreign holder", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19926;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  try {
    await expect(startFlairDirect(port, dataDir)).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFlairDirect rejects with a no-listener error naming no holder when the port is empty and the probe is refused", async () => {
  const home = tempDir("owner-no-listener");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19942;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => ({ kind: "sockets" as const, sockets: [] }));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  let error: unknown;
  try {
    await startFlairDirect(port, dataDir);
  } catch (caught) {
    error = caught;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  expect(error).toBeInstanceOf(HttpListenerOwnershipError);
  const message = (error as Error).message;
  expect(message).toContain(`Nothing is listening on Flair's HTTP port ${port}`);
  expect(message).toContain("Check hdb.log in the logging root configured for the instance at");
  expect(message).not.toMatch(/held by|process \d+/);
});

test("startFlairDirect succeeds when the listener is the spawned pid", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19927;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, SPAWNED));
  setHttpListenerOwnerConnectForTests(async () => "refused");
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
  setHttpListenerOwnerConnectForTests(async () => "refused");
  const realExit = process.exit;
  process.exit = ((code?: number) => {
    throw Object.assign(new Error(`exit ${code}`), { exitCode: code });
  }) as never;
  try {
    const program = new Command();
    registerService(program);
    await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
    expect(verifiedPid).toBe(4242);
  } finally {
    process.exit = realExit;
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("the helper does not resolve the HTTP bind", async () => {
  const home = tempDir("init-bind");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19931;
  process.env.FLAIR_HTTP_BIND = "192.0.2.10";
  setHttpListenerOwnerConnectForTests(async () => "refused");
  setHttpListenerOwnerReadForTests(() => socketsOn(port, SPAWNED));
  try {
    // A bind outside loopback and wildcard must not reach this decision: the
    // helper reads only the port and the dial.
    await expect(cli.verifyHttpListenerOwnershipAfterStart(port, dataDir, SPAWNED)).resolves.toBeUndefined();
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
  setHttpListenerOwnerConnectForTests(async () => "refused");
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

test("an unreadable listener table prints one line on stderr and the start continues", async () => {
  const home = tempDir("owner-unreadable");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19934;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => ({
    kind: "unavailable",
    reason: "lsof does not exist",
    remedy: "install lsof",
  }));
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    console.error = original;
    rmSync(home, { recursive: true, force: true });
  }
  expect(errors.filter((line) => line.includes("Could not verify"))).toHaveLength(1);
}, 20_000);

test("startFlairDirect publishes only once the health wait introduces hdb.pid, using the kernel birth", async () => {
  spawnState.pid = process.pid;
  const home = tempDir("owner-sidecar");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const prior = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;
  writeFileSync(join(dataDir, "flair-daemon.json"), prior);
  const port = 19943;
  let introduced = false;
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (!introduced && /\/health$/i.test(String(url))) {
      introduced = true;
      writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
    }
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(process.pid);
    const sidecar = cli.readSidecar(dataDir);
    expect(sidecar).toMatchObject({ kind: "present", pid: process.pid, port });
    if (sidecar.kind !== "present") throw new Error("no sidecar");
    expect(sidecar.startTimeMs).toBeGreaterThan(Date.now() - process.uptime() * 1000 - 5_000);
    expect(sidecar.startTimeMs).toBeLessThanOrEqual(Date.now());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("startFlairDirect with an unreadable birth keeps the prior record and leaves no temp", async () => {
  const unreadablePid = 999_999_999;
  spawnState.pid = unreadablePid;
  const home = tempDir("owner-sidecar-unknown-birth");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "hdb.pid"), `${unreadablePid}\n`, { mode: 0o600 });
  const prior = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;
  writeFileSync(join(dataDir, "flair-daemon.json"), prior);
  const port = 19944;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, unreadablePid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(unreadablePid);
    expect(readFileSync(join(dataDir, "flair-daemon.json"), "utf-8")).toBe(prior);
    expect(readdirSync(dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

/** The service direct-start bind, with a real publication and an injected health wait. */
function bindStartDeps(
  dataDir: string,
  port: number,
  deps: {
    writeDaemonSidecar: (...args: any[]) => any;
    waitForHealth: (...args: any[]) => Promise<void>;
    readyOpsSocketPosture?: (dataDir: string) => void;
    [other: string]: unknown;
  },
) {
  bindServiceCli({
    afterFailedLaunchdAttempt: () => ({ lines: [], directStart: false }),
    assessInstallTree: () => null,
    buildDirectSpawnEnv: () => ({}),
    closedDirectSpawnEnv: () => ({}),
    defaultDataDir: () => dataDir,
    ensureLaunchdServiceLoaded: async () => ({ label: "unused", migrated: false }),
    flairPackageDir: () => dataDir,
    gatherDaemonEvidence: async () => ({
      dataDirUnsafe: null,
      pidfile: { kind: "absent" as const },
      pidLiveness: null,
      identity: { kind: "none" as const },
      health: { kind: "refused" as const },
    }),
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
    resolveLaunchdLabel: () => ({ label: "unused", plistPath: join(dataDir, "unused.plist"), isLegacy: false }),
    resolveOpsBindHost: () => "127.0.0.1",
    resolveOpsPort: () => port + 1,
    restartFlair: async () => {},
    removeStaleSidecarIfConfirmedDead: () => {},
    stampEngineVersionIfRunning: () => {},
    verifyHttpListenerOwnershipAfterStart: (p: number, d: string, ownPid: number | null) =>
      cli.verifyHttpListenerOwnershipAfterStart(p, d, ownPid),
    waitForProcessExit: async () => {},
    LEGACY_LAUNCHD_LABEL: "ai.tpsdev.flair.legacy",
    STARTUP_TIMEOUT_MS: 1_000,
    ...deps,
  } as never);
}

test("service direct start publishes the sidecar for the pid hdb.pid names during the health wait", async () => {
  spawnState.pid = process.pid;
  const home = tempDir("sd-publish");
  const dataDir = join(home, "data");
  // The operations socket must fit the 103-byte sun_path limit, or start refuses before the health wait.
  expect(Buffer.byteLength(join(dataDir, "operations-server"))).toBeLessThanOrEqual(103);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19945;
  bindStartDeps(dataDir, port, {
    writeDaemonSidecar: (d, p, httpPort) => realSidecar.publishDaemonSidecar(d, p, httpPort, { flairVersion: "9.9.9" }),
    waitForHealth: async () => {
      writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
    },
  });
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  try {
    const program = new Command();
    registerService(program);
    await program.parseAsync(["start"], { from: "user" });
    expect(cli.readSidecar(dataDir)).toMatchObject({ kind: "present", pid: process.pid, port });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

// flair#3585: the data directory is outside a flair home, so only the socket posture step can tighten it.
for (const [label, corrects] of [["corrects", true], ["cannot correct", false]] as const) {
  test(`both direct starts ${corrects ? "record the process without a refusal when" : "name the reason a record was refused when"} the posture step ${label} the directory's mode`, async () => {
    spawnState.pid = process.pid;
    const home = tempDir("sd-mode");
    const savedGroup = process.env.FLAIR_SOCKET_GROUP;
    delete process.env.FLAIR_SOCKET_GROUP;
    const originalError = console.error;
    try {
      for (const [index, start] of ["service", "startFlairDirect"].entries()) {
        const dataDir = join(home, start);
        mkdirSync(dataDir, { mode: 0o700 });
        chmodSync(dataDir, 0o775);
        const port = 19958 + index;
        const becomeReady = () => writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
        const errors: string[] = [];
        console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
        setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
        setHttpListenerOwnerConnectForTests(async () => "refused");
        if (start === "service") {
          bindStartDeps(dataDir, port, {
            writeDaemonSidecar: (d, p, httpPort) => realSidecar.publishDaemonSidecar(d, p, httpPort, { flairVersion: "9.9.9" }),
            waitForHealth: async () => becomeReady(),
            readyOpsSocketPosture: (dir) => { if (corrects) chmodSync(dir, 0o700); },
          });
          const program = new Command();
          registerService(program);
          await program.parseAsync(["start"], { from: "user" });
        } else {
          // The posture step refuses an unknown group before it changes a mode.
          if (!corrects) process.env.FLAIR_SOCKET_GROUP = "no such group";
          globalThis.fetch = (async () => { becomeReady(); return new Response("", { status: 200 }); }) as unknown as typeof fetch;
          const started = startFlairDirect(port, dataDir);
          if (corrects) await started;
          else await expect(started).rejects.toThrow("Invalid FLAIR_SOCKET_GROUP");
        }
        const refusals = errors.filter((line) => line.includes("could not write its process record of this server"));
        if (corrects) {
          expect(refusals, start).toEqual([]);
          expect(cli.readSidecar(dataDir), start).toMatchObject({ kind: "present", pid: process.pid, port });
        } else {
          expect(refusals, start).toHaveLength(1);
          expect(refusals[0], start).toContain("is group-writable");
          expect(refusals[0], start).toContain("chmod g-w");
          expect(cli.readSidecar(dataDir), start).toMatchObject({ kind: "absent" });
        }
      }
    } finally {
      console.error = originalError;
      if (savedGroup === undefined) delete process.env.FLAIR_SOCKET_GROUP;
      else process.env.FLAIR_SOCKET_GROUP = savedGroup;
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
}

const NOT_RUNNING_EVIDENCE = {
  dataDirUnsafe: null, pidfile: { kind: "absent" }, pidLiveness: null, identity: { kind: "none" }, health: { kind: "refused" },
};
const TIMEOUT_TEXT = "Flair failed to start within timeout. Check logs in ";
let evidenceReads = 0;
/** Each step of a direct start that can fail, what it prints, and whether that is a timeout. */
const FAILING_STEPS: Array<{ step: string; seedPending?: true; deps: Record<string, unknown>; prints: string }> = [
  {
    step: "a health wait that runs out",
    deps: { STARTUP_TIMEOUT_MS: 150, waitForHealth: cli.waitForHealth },
    prints: TIMEOUT_TEXT,
  },
  {
    step: "an invalid FLAIR_SOCKET_GROUP",
    deps: { readyOpsSocketPosture: (dir: string) => cli.applyOpsSocketPosture({ socketPath: join(dir, "operations-server"), group: "no such group" }) },
    prints: "❌ Invalid FLAIR_SOCKET_GROUP 'no such group': group names must match ",
  },
  {
    step: "the engine stamp",
    deps: { stampEngineVersionIfRunning: () => { throw new Error("fixture stamp failure"); } },
    prints: "❌ fixture stamp failure",
  },
  {
    step: "the evidence for a pending skill seed",
    seedPending: true,
    deps: {
      gatherDaemonEvidence: async () => {
        evidenceReads += 1;
        if (evidenceReads > 1) throw new Error("fixture evidence failure");
        return NOT_RUNNING_EVIDENCE;
      },
    },
    prints: "❌ fixture evidence failure",
  },
  {
    step: "a pending skill seed without a proven server",
    seedPending: true,
    deps: {},
    prints: "❌ Flair answered health, but this start did not prove the serving process",
  },
];
for (const [index, { step, seedPending, deps, prints }] of FAILING_STEPS.entries()) {
  test(`service direct start names ${step} in its own words, exits 1 and still writes the record`, async () => {
    spawnState.pid = process.pid;
    evidenceReads = 0;
    const dataDir = join(tempDir("sd-step"), "data");
    mkdirSync(dataDir, { mode: 0o700 });
    // The pid appears during the health wait, so only the last attempt can write the record.
    const becomeReady = () => writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
    if (seedPending) writeFileSync(skillSeedPendingPath(dataDir), "");
    const port = 19962 + index;
    bindStartDeps(dataDir, port, {
      writeDaemonSidecar: (d, p, httpPort) => realSidecar.publishDaemonSidecar(d, p, httpPort, { flairVersion: "9.9.9" }),
      waitForHealth: async () => becomeReady(),
      ...deps,
    });
    globalThis.fetch = (async () => { becomeReady(); return new Response("", { status: 503 }); }) as unknown as typeof fetch;
    setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
    setHttpListenerOwnerConnectForTests(async () => "refused");
    const errors: string[] = [];
    const exitCodes: unknown[] = [];
    const originalError = console.error;
    const realExit = process.exit;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    process.exit = ((code?: number) => {
      exitCodes.push(code);
      throw new Error("fixture exit");
    }) as never;
    try {
      const program = new Command();
      registerService(program);
      await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow("fixture exit");
    } finally {
      process.exit = realExit;
      console.error = originalError;
    }
    expect(errors[0]).toStartWith(prints === TIMEOUT_TEXT ? `❌ ${TIMEOUT_TEXT}${join(dataDir, "harper.log")}` : prints);
    if (prints !== TIMEOUT_TEXT) expect(errors.join("\n")).not.toContain("timeout");
    expect(exitCodes[0]).toBe(1);
    expect(cli.readSidecar(dataDir)).toMatchObject({ kind: "present", pid: process.pid, port });
  }, 20_000);
}

const unconfirmed = async () => ({ recorded: false, confirmation: "flair", detail: "fixture: not confirmed" });
/** What `flair start` under launchd does when one step fails: `fallsBack` names the steps up to the owner check. */
const LAUNCHD_STEPS: Array<{ step: string; fallsBack: boolean; deps: Record<string, unknown>; error: string }> = [
  { step: "the load", fallsBack: true, deps: { ensureLaunchdServiceLoaded: () => { throw new Error("fixture load failure"); } }, error: "fixture load failure" },
  { step: "the health wait", fallsBack: true, deps: { recordManagedStartSidecar: async () => { throw new Error("fixture health failure"); } }, error: "fixture health failure" },
  { step: "the owner check", fallsBack: true, deps: { verifyHttpListenerOwnershipAfterStart: async () => { throw new Error("fixture check failure"); } }, error: "fixture check failure" },
  { step: "the socket posture", fallsBack: false, deps: { readyOpsSocketPosture: () => { throw new Error("fixture posture failure"); } }, error: "fixture posture failure" },
  { step: "the engine stamp", fallsBack: false, deps: { stampEngineVersionIfRunning: () => { throw new Error("fixture stamp failure"); } }, error: "fixture stamp failure" },
  {
    step: "the report on an unconfirmed process",
    fallsBack: false,
    deps: { recordManagedStartSidecar: unconfirmed, observeLaunchdManagement: () => { throw new Error("fixture report failure"); } },
    error: "fixture report failure",
  },
];
async function launchdStart(port: number, deps: Record<string, unknown>, prepare?: (dataDir: string) => void) {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const home = tempDir("launchd-step");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  prepare?.(dataDir);
  const plistPath = join(home, "job.plist");
  writeFileSync(plistPath, "<plist></plist>");
  const fallbacks: string[] = [];
  const noDirectStart = () => { throw new Error("a direct start must not run"); };
  bindStartDeps(dataDir, port, {
    writeDaemonSidecar: noDirectStart,
    waitForHealth: noDirectStart,
    resolveLaunchdLabel: () => ({ label: "unused", plistPath, isLegacy: false }),
    recordManagedStartSidecar: async () => ({ recorded: true, pid: process.pid, detail: "fixture" }),
    readLaunchdJobPid: () => process.pid,
    afterFailedLaunchdAttempt: (_actor: string, _label: string, _labels: string[], err: Error) => {
      fallbacks.push(err.message);
      return { lines: ["fixture fallback"], directStart: false };
    },
    ...deps,
  });
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  const errors: string[] = [];
  const exitCodes: unknown[] = [];
  const originalError = console.error;
  const realExit = process.exit;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  process.exit = ((code?: number) => {
    exitCodes.push(code);
    throw new Error("fixture exit");
  }) as never;
  try {
    const program = new Command();
    registerService(program);
    await program.parseAsync(["start"], { from: "user" }).catch((err) => { if (err.message !== "fixture exit") throw err; });
  } finally {
    process.exit = realExit;
    console.error = originalError;
  }
  return { errors, exitCodes, fallbacks };
}
for (const [index, { step, fallsBack, deps, error }] of LAUNCHD_STEPS.entries()) {
  test(`launchd start: an error in ${step} ${fallsBack ? "goes to the fallback" : "leaves the job loaded, names itself and exits 1"}`, async () => {
    expect(await launchdStart(19970 + index, deps)).toEqual({
      errors: [fallsBack ? "fixture fallback" : `❌ ${error}\n   The launchd job stays loaded.`],
      exitCodes: [1],
      fallbacks: fallsBack ? [error] : [],
    });
  }, 20_000);
}

test("launchd start: a skill seed that fails is a warning, and the job stays loaded", async () => {
  const savedPass = process.env.FLAIR_ADMIN_PASS;
  process.env.FLAIR_ADMIN_PASS = "fixture";
  globalThis.fetch = (async () => { throw new Error("fixture seed failure"); }) as unknown as typeof fetch;
  try {
    const { errors, exitCodes, fallbacks } = await launchdStart(19976, {}, (dataDir) => writeFileSync(skillSeedPendingPath(dataDir), ""));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toStartWith("⚠️  Flair started, but the using-flair skill seed is still pending: ");
    expect(errors[0]).toContain("fixture seed failure");
    expect({ exitCodes, fallbacks }).toEqual({ exitCodes: [], fallbacks: [] });
  } finally {
    if (savedPass === undefined) delete process.env.FLAIR_ADMIN_PASS;
    else process.env.FLAIR_ADMIN_PASS = savedPass;
  }
}, 20_000);

test("service direct start publishes after a rejecting health wait and reports the start failure", async () => {
  spawnState.pid = process.pid;
  const home = tempDir("sd-reject");
  const dataDir = join(home, "data");
  // The operations socket must fit the 103-byte sun_path limit, or start refuses before the health wait.
  expect(Buffer.byteLength(join(dataDir, "operations-server"))).toBeLessThanOrEqual(103);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19946;
  bindStartDeps(dataDir, port, {
    writeDaemonSidecar: (d, p, httpPort) => realSidecar.publishDaemonSidecar(d, p, httpPort, { flairVersion: "9.9.9" }),
    waitForHealth: async () => {
      writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
      throw new Error("fixture health rejection");
    },
  });
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  const realExit = process.exit;
  process.exit = ((code?: number) => {
    throw Object.assign(new Error("fixture exit"), { exitCode: code });
  }) as never;
  let sidecar: ReturnType<typeof cli.readSidecar> | undefined;
  try {
    const program = new Command();
    registerService(program);
    await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow("fixture exit");
    sidecar = cli.readSidecar(dataDir);
  } finally {
    process.exit = realExit;
    console.error = originalError;
    rmSync(home, { recursive: true, force: true });
  }
  expect(errors.join("\n")).toContain("Flair failed to start within timeout");
  expect(errors.join("\n")).not.toContain("fixture publication");
  expect(sidecar).toMatchObject({ kind: "present", pid: process.pid, port });
}, 20_000);

// The two exit states Node can report for a spawned child: an exit code, or the signal that ended it.
const EXIT_STATES = [
  ["an exit code", { exitCode: 1, signalCode: null }],
  ["a signal", { exitCode: null, signalCode: "SIGKILL" }],
] as const;

for (const [label, exit] of EXIT_STATES) {
  test(`service direct start publishes nothing when the spawn double reports ${label} during the health wait (simulated exit state)`, async () => {
    spawnState.pid = process.pid;
    const home = tempDir("sd-reject-exit");
    const dataDir = join(home, "data");
    // The operations socket must fit the 103-byte sun_path limit, or start refuses before the health wait.
    expect(Buffer.byteLength(join(dataDir, "operations-server"))).toBeLessThanOrEqual(103);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const prior = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;
    writeFileSync(join(dataDir, "flair-daemon.json"), prior);
    const port = 19956;
    bindStartDeps(dataDir, port, {
      writeDaemonSidecar: (d, p, httpPort) => realSidecar.publishDaemonSidecar(d, p, httpPort, { flairVersion: "9.9.9" }),
      waitForHealth: async () => {
        writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
        spawnState.exitCode = exit.exitCode;
        spawnState.signalCode = exit.signalCode;
        throw new Error("fixture health rejection");
      },
    });
    setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
    setHttpListenerOwnerConnectForTests(async () => "refused");
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    const realExit = process.exit;
    process.exit = ((code?: number) => {
      throw Object.assign(new Error("fixture exit"), { exitCode: code });
    }) as never;
    let kept: string | undefined;
    let temps: string[] = [];
    try {
      const program = new Command();
      registerService(program);
      await expect(program.parseAsync(["start"], { from: "user" })).rejects.toThrow("fixture exit");
      kept = readFileSync(join(dataDir, "flair-daemon.json"), "utf-8");
      temps = readdirSync(dataDir).filter((name) => name.endsWith(".tmp"));
    } finally {
      process.exit = realExit;
      console.error = originalError;
      rmSync(home, { recursive: true, force: true });
    }
    expect(errors.join("\n")).toContain("Flair failed to start within timeout");
    expect(errors.join("\n")).not.toContain("fixture publication");
    expect(kept).toBe(prior);
    expect(temps).toEqual([]);
  }, 20_000);
}

test("startFlairDirect publishes after a rejecting health wait and keeps the health error", async () => {
  spawnState.pid = process.pid;
  const home = tempDir("start-direct-sidecar-reject");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19948;
  let dateOffset = 0;
  const realNow = Date.now;
  globalThis.fetch = (async () => {
    writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
    dateOffset = 120_002;
    return new Response("", { status: 500 });
  }) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  Date.now = () => realNow() + dateOffset;
  let sidecar: ReturnType<typeof cli.readSidecar> | undefined;
  try {
    await expect(startFlairDirect(port, dataDir)).rejects.toThrow("did not respond within 60000ms");
    sidecar = cli.readSidecar(dataDir);
  } finally {
    Date.now = realNow;
    rmSync(home, { recursive: true, force: true });
  }
  expect(sidecar).toMatchObject({ kind: "present", pid: process.pid, port });
}, 20_000);

for (const [label, exit] of EXIT_STATES) {
  test(`startFlairDirect publishes nothing when the spawn double reports ${label} during the health wait (simulated exit state)`, async () => {
    spawnState.pid = process.pid;
    const home = tempDir("start-direct-sidecar-reject-exit");
    const dataDir = join(home, ".flair", "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const prior = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;
    writeFileSync(join(dataDir, "flair-daemon.json"), prior);
    const port = 19957;
    let dateOffset = 0;
    const realNow = Date.now;
    globalThis.fetch = (async () => {
      writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
      spawnState.exitCode = exit.exitCode;
      spawnState.signalCode = exit.signalCode;
      dateOffset = 120_002;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
    setHttpListenerOwnerConnectForTests(async () => "refused");
    Date.now = () => realNow() + dateOffset;
    let kept: string | undefined;
    let temps: string[] = [];
    try {
      await expect(startFlairDirect(port, dataDir)).rejects.toThrow("did not respond within 60000ms");
      kept = readFileSync(join(dataDir, "flair-daemon.json"), "utf-8");
      temps = readdirSync(dataDir).filter((name) => name.endsWith(".tmp"));
    } finally {
      Date.now = realNow;
      rmSync(home, { recursive: true, force: true });
    }
    expect(kept).toBe(prior);
    expect(temps).toEqual([]);
  }, 20_000);
}

test("startFlairDirect keeps the health error when the final publication throws", async () => {
  spawnState.pid = process.pid;
  const home = tempDir("start-direct-sidecar-throw");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19947;
  let dateOffset = 0;
  const realNow = Date.now;
  globalThis.fetch = (async () => {
    writeFileSync(join(dataDir, "hdb.pid"), `${process.pid}\n`, { mode: 0o600 });
    dateOffset = 120_002;
    return new Response("", { status: 500 });
  }) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, process.pid));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  publishState.throwOnCall = 2;
  Date.now = () => realNow() + dateOffset;
  try {
    let error: unknown;
    try {
      await startFlairDirect(port, dataDir);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("did not respond within 60000ms");
    expect((error as Error).message).not.toContain("fixture publication failure");
    expect(publicationMock.mock.results.map(result => result.type)).toEqual(["return", "throw"]);
    expect(publicationMock.mock.results[1].value).toBe(publishState.injected);
  } finally {
    Date.now = realNow;
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("restartFlair wires the owner check into the systemd after-health step", async () => {
  const home = tempDir("owner-systemd");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19935;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  let sawAfterHealthy = false;
  try {
    await expect(restartFlair(port, dataDir, {
      platform: "linux",
      restartOnLinux: async (build) => {
        const deps = build();
        expect(deps.afterHealthy).toBeDefined();
        sawAfterHealthy = true;
        await deps.afterHealthy!(4242);
        return "systemd";
      },
    })).rejects.toThrow(`HTTP port ${port} is held by process 9999`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  expect(sawAfterHealthy).toBe(true);
}, 20_000);

test("a launchd start job with no pid continues and the owner check prints one line when the recorded pid is the holder", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const home = tempDir("launchd-nopid");
  const dataDir = join(home, "data");
  const plistDir = join(home, "Library", "LaunchAgents");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(plistDir, { recursive: true });
  const label = "ai.tpsdev.flair.test";
  const plistPath = join(plistDir, `${label}.plist`);
  writeFileSync(plistPath, "<plist></plist>");
  const port = 19938;
  writeFileSync(join(dataDir, "hdb.pid"), "9999", { mode: 0o600 });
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
    gatherDaemonOwnerEvidence: () => ({ pidfile: { kind: "present", pid: 9999 } }),
    guardEngineNotBackwards: () => {},
    harperBinNotFoundMessage: () => "no harper",
    harperSearchRoots: () => [],
    launchdLabel: () => label,
    observeLaunchdLoadability: () => ({ state: "available" }),
    observeLaunchdManagement: () => ({ state: "no-service", detail: "not checked" }),
    probeHealth: async () => ({ kind: "refused" }),
    readyOpsSocketPosture: () => {},
    readLaunchdJobPid: () => null,
    recordManagedStartSidecar: async () => ({ recorded: false, pid: null, confirmation: "foreign", detail: "no identity sidecar was written" }),
    resolveHarperBin: () => ({ path: null, searched: [] }),
    resolveHttpBindHost: () => "127.0.0.1",
    resolveHttpPort: () => port,
    resolveLaunchdLabel: () => ({ label, plistPath, isLegacy: false }),
    resolveOpsBindHost: () => "127.0.0.1",
    resolveOpsPort: () => 19939,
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
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    const program = new Command();
    registerService(program);
    await program.parseAsync(["start"], { from: "user" });
  } finally {
    console.error = original;
    rmSync(home, { recursive: true, force: true });
  }
  expect(verifiedPid).toBeNull();
  expect(errors.filter((line) => line.includes("Could not verify"))).toHaveLength(1);
  expect(errors.join("\n")).toContain("no pid is known for this instance's Harper: the service manager reported none, or the recorded pid could not be read");
  expect(errors.join("\n")).toContain("Check that Flair's service is running and that the instance's hdb.pid is readable, then start Flair again.");
}, 20_000);

test("a systemd after-health step with MainPID=0 continues and the owner check prints one line when the recorded pid is the holder", async () => {
  const home = tempDir("owner-systemd-zero");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "hdb.pid"), "9999", { mode: 0o600 });
  const port = 19940;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => "refused");
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await expect(restartFlair(port, dataDir, {
      platform: "linux",
      restartOnLinux: async (build) => {
        const deps = build();
        await deps.afterHealthy!(null);
        return "systemd";
      },
    })).resolves.toBeUndefined();
  } finally {
    console.error = original;
    rmSync(home, { recursive: true, force: true });
  }
  expect(errors.filter((line) => line.includes("Could not verify"))).toHaveLength(1);
  expect(errors.join("\n")).toContain("no pid is known for this instance's Harper: the service manager reported none, or the recorded pid could not be read");
  expect(errors.join("\n")).toContain("Check that Flair's service is running and that the instance's hdb.pid is readable, then start Flair again.");
}, 20_000);

test("a start path with an injected probe timeout continues and the owner check prints one line", async () => {
  const home = tempDir("owner-probe-timeout");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19941;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => ({ kind: "sockets" as const, sockets: [] }));
  setHttpListenerOwnerConnectForTests((dial, p, timeout) =>
    probeHttpEndpoint(dial, p, timeout, stubConnect(({ timeout: fire }) => fire())));
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    console.error = original;
    rmSync(home, { recursive: true, force: true });
  }
  expect(errors.filter((line) => line.includes("Could not verify"))).toHaveLength(1);
}, 20_000);
