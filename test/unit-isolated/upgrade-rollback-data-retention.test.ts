/**
 * Runs the real upgrade command with real snapshot, rename and extract I/O,
 * except where a test injects a failure. The stand-ins are set up below; no
 * listener or installed service is needed. Run in its own Bun process.
 */
import { describe, test, expect, mock, spyOn, afterAll, afterEach, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { DaemonEvidence } from "../../src/lib/daemon-liveness.ts";
import * as globalBinPath from "../../src/install/global-bin-path.ts";
import * as snapshotExtract from "../../src/lib/safe-snapshot-extract.ts";
import * as plainTree from "../../src/lib/upgrade-plain-tree.ts";

setDefaultTimeout(30_000);
const TEST_HOME = mkdtempSync(join(tmpdir(), "flair-rollback-retain-"));
const SAVED_ENV = { ...process.env };
for (const key of Object.keys(process.env)) {
  if (/^(FLAIR_|HARPER_|HDB_|FABRIC_|npm_config_)/i.test(key) || key === "ROOTPATH") delete process.env[key];
}
process.env.HOME = TEST_HOME;
process.env.npm_config_registry = "https://registry.npmjs.org";
process.env.npm_config_userconfig = join(TEST_HOME, "user-npmrc");
process.env.npm_config_globalconfig = join(TEST_HOME, "global-npmrc");
writeFileSync(process.env.npm_config_userconfig, "");
writeFileSync(process.env.npm_config_globalconfig, "");
mock.module("node:os", () => {
  const actual = { ...require("node:os") };
  return { ...actual, homedir: () => TEST_HOME };
});
let healthRefused = false;
let registryDependencies: Record<string, string> = { harper: "4.7.0" };
/** What the registry says about 0.54.1, the version that the pre-upgrade check reported; undefined: not deprecated. */
let previousDeprecated: string | undefined;
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/Health") {
    if (healthRefused) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    return new Response("ok");
  }
  if (url.hostname !== "registry.npmjs.org") throw new Error(`Unexpected request: ${url}`);
  const previous = url.pathname.endsWith("/0.54.1");
  return Response.json({
    name: "@tpsdev-ai/flair",
    version: previous ? "0.54.1" : "0.54.2",
    dependencies: registryDependencies,
    ...(previous && previousDeprecated !== undefined ? { deprecated: previousDeprecated } : {}),
  });
}) as typeof fetch);

const { program } = await import("../../src/cli.ts");
const { rebindCli } = await import("../../src/commands/upgrade.ts");
const { clearNpmRegistryCache } = await import("../../src/lib/npm-registry.ts");
const START_ERROR = "test restart failure";
let restartCalls = 0;

function bindSeams(): void {
  restartCalls = 0;
  clearNpmRegistryCache();
  rebindCli({
    probeBinVersion: (_exec: unknown, bin: string) => bin === "flair" ? "0.54.1" : null,
    probeLibVersion: () => null,
    probeOpenclawPluginVersion: () => null,
    runPackageInstall: () => {},
    applyPlainTreeUpgrade: async () => { throw new Error("this test did not expect a plain-tree swap"); },
    resolveHttpPort: () => 19926,
  });
}

async function runUpgrade(args: string[]): Promise<{ code: number; out: string; lines: string[] }> {
  const lines: string[] = [];
  let code = 0;
  const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map((x) => String(x)).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    lines.push(a.map((x) => String(x)).join(" "));
  });
  const exitSpy = spyOn(process, "exit").mockImplementation(((c?: number) => {
    code = c ?? 0;
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit);
  try {
    await program.parseAsync(["node", "flair", "upgrade", ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith("process.exit(")) throw err;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { code, out: lines.join("\n"), lines };
}

/** Read every fixture file as bytes, including nested post-snapshot writes. */
function dataFiles(dir: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  function walk(relative: string): void {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const name = join(relative, entry.name);
      if (entry.isDirectory()) walk(name);
      else files[name] = readFileSync(join(dir, name));
    }
  }
  walk("");
  return files;
}

const STOPPED_EVIDENCE: DaemonEvidence = {
  dataDirUnsafe: null,
  pidfile: { kind: "absent" },
  pidLiveness: null,
  identity: { kind: "none" },
  health: { kind: "refused" },
};

async function prepareDataRollback() {
  bindSeams();
  const root = realpathSync(mkdtempSync(join(TEST_HOME, "rollback-data-")));
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "database"), { recursive: true });
  writeFileSync(join(dataDir, "config.yaml"), "original: config\n");
  writeFileSync(join(dataDir, "database", "wal.bin"), Buffer.from([1, 0, 2, 255]));
  const snapshotFiles = dataFiles(dataDir);
  let currentFiles = snapshotFiles;
  const events: string[] = [];
  rebindCli({
    defaultDataDir: () => dataDir,
    // No installed engine metadata: force the precautionary engine snapshot.
    flairPackageDir: () => join(root, "package"),
    stopFlairProcess: async (_port: number, target: string) => {
      expect(target).toBe(dataDir);
      events.push("stop");
    },
    gatherDaemonEvidence: async (_port: number, target: string) => {
      expect(target).toBe(dataDir);
      events.push("confirm-stopped");
      return STOPPED_EVIDENCE;
    },
    startFlairProcess: async () => {
      events.push("snapshot-restart");
      // The old server accepts these writes AFTER the real archive was made.
      writeFileSync(join(dataDir, "database", "wal.bin"), Buffer.from([0, 255, 7, 99, 0]));
      writeFileSync(join(dataDir, "database", "new-write.bin"), Buffer.from([128, 0, 255, 10]));
      currentFiles = dataFiles(dataDir);
    },
    restartAfterUpgrade: async () => {
      restartCalls += 1;
      events.push("restart");
      throw new Error(START_ERROR);
    },
  });
  return { root, dataDir, snapshotFiles, currentFiles: () => currentFiles, events };
}

describe("engine-change rollback data retention", () => {
  test("restores the snapshot and reports a timestamped sibling with every pre-restore byte intact", async () => {
    const fixture = await prepareDataRollback();
    const { code, out, lines } = await runUpgrade(["--no-verify"]);
    const retained = lines.find((line) => line.startsWith("  Current data retained at: "))?.slice("  Current data retained at: ".length);

    expect(code).toBe(1); // The rollback restart fails; retention must still survive.
    expect(out).toContain("snapshot restored");
    expect(out).toContain("KNOWN-BROKEN");
    expect(out).toContain("A pre-upgrade data snapshot was restored");
    expect(retained).toBeDefined();
    expect(dirname(retained!)).toBe(fixture.root);
    expect(basename(retained!)).toMatch(/^data\.pre-rollback-\d{4}-\d{2}-\d{2}T[\d-]+Z-.+$/);
    expect(existsSync(retained!)).toBe(true);
    expect(dataFiles(retained!)).toEqual(fixture.currentFiles());
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.snapshotFiles);
    expect(out).toContain(`move ${retained} back to ${fixture.dataDir}`);
    expect(out).toContain("To recover writes made after the snapshot: stop Flair");
    expect(out).toContain("Harper engine version that wrote it");
    expect(fixture.events).toEqual(["stop", "snapshot-restart", "restart", "stop", "confirm-stopped", "restart"]);
    expect(restartCalls).toBe(2);
  });

  test("a failed move-aside leaves all current data unchanged and never extracts the snapshot", async () => {
    const fixture = await prepareDataRollback();
    const realRename = fs.renameSync;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (source === fixture.dataDir) throw new Error("EACCES: move-aside denied");
      return realRename(source, destination);
    });
    const extractSpy = spyOn(snapshotExtract, "extractSnapshotSafely");
    try {
      const { code, out } = await runUpgrade(["--no-verify"]);
      expect(code).toBe(1);
      expect(renameSpy).toHaveBeenCalled();
      expect(extractSpy).not.toHaveBeenCalled();
      expect(dataFiles(fixture.dataDir)).toEqual(fixture.currentFiles());
      expect(out).toContain("refusing snapshot restore");
      expect(out).toContain("EACCES: move-aside denied");
      expect(out).toContain(`${fixture.dataDir} was not moved or replaced; no snapshot was restored`);
      expect(out).not.toContain("Current data retained at:");
      expect(out).not.toContain("✅ snapshot restored");
      expect(restartCalls).toBe(1);
    } finally {
      renameSpy.mockRestore();
      extractSpy.mockRestore();
    }
  });

  test("a failed stop refuses restoration without moving or replacing current data", async () => {
    const fixture = await prepareDataRollback();
    let stops = 0;
    rebindCli({
      stopFlairProcess: async () => {
        if (++stops > 1) throw new Error("stop denied");
      },
    });
    const { code, out } = await runUpgrade(["--no-verify"]);
    expect(code).toBe(1);
    expect(stops).toBe(2);
    expect(out).toContain("refusing snapshot restore");
    expect(out).toContain("stop denied");
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.currentFiles());
    expect(readdirSync(fixture.root)).toEqual(["data"]);
    expect(restartCalls).toBe(1);
  });

  test.each([
    ["live pid despite refused /Health", {
      ...STOPPED_EVIDENCE,
      pidfile: { kind: "present", pid: 123 },
      pidLiveness: { kind: "alive" },
      identity: { kind: "verified", pid: 123 },
    }],
    ["listener still responding", { ...STOPPED_EVIDENCE, health: { kind: "ok" } }],
    ["unknown health", { ...STOPPED_EVIDENCE, health: { kind: "unreachable" } }],
  ] satisfies Array<[string, DaemonEvidence]>)("refuses restoration when stop returns but evidence shows %s", async (_label, evidence) => {
    const fixture = await prepareDataRollback();
    rebindCli({ gatherDaemonEvidence: async () => evidence });
    const { code, out } = await runUpgrade(["--no-verify"]);
    expect(code).toBe(1);
    expect(out).toContain("instance is not confirmed stopped");
    expect(out).toContain("no snapshot was restored");
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.currentFiles());
    expect(readdirSync(fixture.root)).toEqual(["data"]);
    expect(restartCalls).toBe(1);
  });

  test("an extraction failure still reports and preserves every retained byte", async () => {
    const fixture = await prepareDataRollback();
    const extractSpy = spyOn(snapshotExtract, "extractSnapshotSafely").mockRejectedValue(new Error("extract failed"));
    try {
      const { code, out, lines } = await runUpgrade(["--no-verify"]);
      const retained = lines.find((line) => line.startsWith("  Current data retained at: "))?.slice("  Current data retained at: ".length);
      expect(code).toBe(1);
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(out).toContain("snapshot restore failed: extract failed");
      expect(retained).toBeDefined();
      expect(dataFiles(retained!)).toEqual(fixture.currentFiles());
      expect(out).toContain(`Pre-restore data remains intact at ${retained}`);
      expect(out).toContain("To recover writes made after the snapshot");
      expect(restartCalls).toBe(1);
    } finally {
      extractSpy.mockRestore();
    }
  });

  test.each([false, true])("stops the plain-tree systemd unit before retention (stop failure: %s)", async (stopFails) => {
    const fixture = await prepareDataRollback();
    const tree = join(fixture.root, "package");
    const writeTree = (version: string) => {
      mkdirSync(join(tree, "dist"), { recursive: true });
      writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "@tpsdev-ai/flair", version }));
      writeFileSync(join(tree, "dist", "cli.js"), "#!/usr/bin/env node\n");
    };
    writeTree("0.54.1");
    const units = [{ name: "flair.service", path: "/fixture/flair.service", scope: "system" as const }];
    const findSpy = spyOn(plainTree, "findSystemdUnitsForTree").mockReturnValue(units);
    const restartSpy = spyOn(plainTree, "restartSystemdUnits").mockImplementation(() => {
      fixture.events.push("unit-restart");
      throw new Error(START_ERROR);
    });
    const stopSpy = spyOn(plainTree, "stopSystemdUnits").mockImplementation(() => {
      fixture.events.push("unit-stop");
      if (stopFails) throw new Error("systemd stop failed");
    });
    rebindCli({
      applyPlainTreeUpgrade: async (plan) => {
        fs.renameSync(plan.treeDir, plan.previousDir);
        writeTree("0.54.2");
      },
    });
    try {
      const { code, out, lines } = await runUpgrade(["--no-verify", "--tree", tree]);
      expect(code).toBe(1);
      expect(stopSpy).toHaveBeenCalledWith(units);
      if (stopFails) {
        expect(out).toContain("refusing snapshot restore");
        expect(out).toContain("systemd stop failed");
        expect(dataFiles(fixture.dataDir)).toEqual(fixture.currentFiles());
        expect(fixture.events).toEqual(["stop", "snapshot-restart", "unit-restart", "unit-stop"]);
      } else {
        const retained = lines.find((line) => line.startsWith("  Current data retained at: "))?.slice("  Current data retained at: ".length);
        expect(retained).toBeDefined();
        expect(dataFiles(retained!)).toEqual(fixture.currentFiles());
        expect(dataFiles(fixture.dataDir)).toEqual(fixture.snapshotFiles);
        expect(fixture.events).toEqual(["stop", "snapshot-restart", "unit-restart", "unit-stop", "stop", "confirm-stopped", "unit-restart"]);
      }
    } finally {
      findSpy.mockRestore();
      restartSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  test.each([
    ["a requested snapshot", ["--snapshot", "--no-engine-snapshot"], true],
    ["an engine-change snapshot", [], true],
    ["a snapshot with --no-restart", ["--no-restart"], false],
  ])("keeps a previously stopped instance stopped through %s", async (_label, snapshotArgs, shouldRestart) => {
    const fixture = await prepareDataRollback();
    healthRefused = true;
    rebindCli({
      startFlairProcess: async () => {
        fixture.events.push("snapshot-restart");
        healthRefused = false;
      },
    });
    try {
      const { code, out } = await runUpgrade(["--no-verify", ...snapshotArgs]);
      expect(out).toContain("✅ Snapshot:");
      expect(code).toBe(0);
      expect(out).toContain(shouldRestart ? "Next: flair start" : "Run: flair restart");
      expect(fixture.events).toEqual(shouldRestart ? ["stop", "restart"] : ["stop"]);
      expect(healthRefused).toBe(true);
      expect(restartCalls).toBe(shouldRestart ? 1 : 0);
    } finally {
      healthRefused = false;
    }
  });

  test("a failed snapshot also leaves a previously stopped instance stopped", async () => {
    const fixture = await prepareDataRollback();
    healthRefused = true;
    rebindCli({
      stopFlairProcess: async () => {
        fixture.events.push("stop");
        rmSync(fixture.dataDir, { recursive: true });
      },
      startFlairProcess: async () => {
        fixture.events.push("snapshot-restart");
      },
    });
    try {
      const { code, out } = await runUpgrade(["--no-verify", "--snapshot"]);
      expect(code).toBe(1);
      expect(out).toContain("snapshot failed:");
      expect(out).toContain("Aborting upgrade — no packages were changed");
      expect(fixture.events).toEqual(["stop"]);
      expect(restartCalls).toBe(0);
    } finally {
      healthRefused = false;
    }
  });
});

describe("--no-engine-snapshot opt-out (flair#3681)", () => {
  const SNAPSHOT_ROOT = join(TEST_HOME, ".flair", "upgrade-snapshots");
  const optOutLines = [
    "The Harper engine version may change (unknown → unknown); no snapshot is taken because --no-engine-snapshot was passed.",
    "If this upgrade has to be rolled back, the previous Flair may not start on the changed data, and this upgrade leaves no snapshot to restore.",
  ];

  const knownOptOutLines = [
    "Harper engine version changing (4.6.0 → 4.7.0); no snapshot is taken because --no-engine-snapshot was passed.",
    optOutLines[1],
  ];

  function snapshotEntries(): string[] {
    return existsSync(SNAPSHOT_ROOT) ? readdirSync(SNAPSHOT_ROOT) : [];
  }

  interface PackageParts { version?: string; cli?: boolean; harper?: string }

  /** Replace the package folder with real files; a part that is left out is absent from the disk. */
  function writePackage(dir: string, parts: PackageParts): void {
    rmSync(dir, { recursive: true, force: true });
    if (parts.version) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@tpsdev-ai/flair", version: parts.version }));
    }
    if (parts.cli) {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "cli.js"), "#!/usr/bin/env node\n");
    }
    if (parts.harper) {
      const harperDir = join(dir, "node_modules", "harper");
      mkdirSync(harperDir, { recursive: true });
      writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: parts.harper }));
    }
  }

  const PREVIOUS: PackageParts = { version: "0.54.1", cli: true, harper: "4.6.0" };
  const UPGRADED: PackageParts = { version: "0.54.2", cli: true, harper: "4.7.0" };

  let prefixSpy: { mockRestore(): void } | undefined;
  afterEach(() => {
    prefixSpy?.mockRestore();
    prefixSpy = undefined;
  });

  /** Real package files at the place npm uses for a global install, so that the command takes the npm lane. */
  function installGlobally(fixture: { root: string }, parts: PackageParts): string {
    const prefix = join(fixture.root, "npm");
    const packageDir = globalBinPath.npmGlobalFlairPackageDir(prefix, process.platform);
    writePackage(packageDir, parts);
    prefixSpy = spyOn(globalBinPath, "resolveNpmGlobalPrefix").mockResolvedValue(prefix);
    rebindCli({ flairPackageDir: () => packageDir });
    return packageDir;
  }

  /** The opt-out warning: its first line and the one printed after it, without colour codes. */
  function warning(lines: string[]): string[] {
    const plain = lines.map((line) => stripVTControlCharacters(line));
    const start = plain.findIndex((line) => line.includes("because --no-engine-snapshot was passed."));
    return start === -1 ? [] : plain.slice(start, start + 2);
  }

  /** The lines from the refusal's headline to the end of the output. */
  function refusal(lines: string[]): string[] {
    const start = lines.findIndex((line) => /^\n❌ (Cannot|Nothing to) roll back: /.test(line));
    return start === -1 ? [] : lines.slice(start);
  }

  function nothingToRollBack(dataDir: string): string[] {
    return [
      `\n❌ Nothing to roll back: @tpsdev-ai/flair@0.54.1 with Harper 4.6.0 is installed, the versions from before this upgrade. ${dataDir} was not changed by the rollback.`,
      "   Resolve the failures above, then: flair restart",
    ];
  }

  function cannotRollBack(dataDir: string, engine: string, installed: { version: string } | { unreadable: string }): string[] {
    const known = "version" in installed;
    return [
      `\n❌ Cannot roll back: the Harper engine version ${engine}, and this upgrade took no snapshot.`,
      `   The previous Flair may not be able to open the current data. Nothing was rolled back, and ${dataDir} was not changed by the rollback.`,
      known
        ? `   Installed now: @tpsdev-ai/flair@${installed.version}`
        : `   The installed version of @tpsdev-ai/flair could not be read: ${installed.unreadable}`,
      "   A snapshot was skipped because --no-engine-snapshot was passed.",
      "   Recovery options:",
      known
        ? "   1. Keep the installed version: resolve the failure above, then: flair restart"
        : "   1. Go on to 0.54.2: resolve the failure above, install it, then: flair restart",
      "   2. Go back to 0.54.1: install it, and restore from a `flair backup` JSON export on a fresh data directory.",
    ];
  }

  /** The same lines for a previous CLI version in the package folder that differs from the reported 0.54.1, or is unresolved (null). */
  function cannotRollBackElsewhere(packageDir: string, held: string | null, ...args: Parameters<typeof cannotRollBack>): string[] {
    const folder = held === null
      ? `. The package folder is ${packageDir}; the previous Flair version in this folder could not be established`
      : `, but ${packageDir} held ${held}`;
    return [
      ...cannotRollBack(...args).slice(0, -1),
      `   2. Go back: the version check before this upgrade reported 0.54.1${folder}. Find out which version served this data, install it, and restore from a \`flair backup\` JSON export on a fresh data directory.`,
    ];
  }

  /** The default fixture has no installed engine metadata, so the engine is treated as changing. */
  async function prepareWithRestart() {
    const fixture = await prepareDataRollback();
    rebindCli({ restartAfterUpgrade: async () => {} });
    return fixture;
  }

  test("an engine change with the option takes no snapshot and says what is given up", async () => {
    const fixture = await prepareWithRestart();
    const before = snapshotEntries();
    const { code, out, lines } = await runUpgrade(["--no-verify", "--no-engine-snapshot"]);
    expect(code).toBe(0);
    expect(out).not.toContain("✅ Snapshot:");
    expect(snapshotEntries()).toEqual(before);
    expect(fixture.events).toEqual([]);
    expect(warning(lines)).toEqual(optOutLines);
    expect(out).not.toContain("No pre-upgrade snapshot will be taken.");
  });

  test("the same engine change without the option still snapshots and does not print those lines", async () => {
    const fixture = await prepareWithRestart();
    const { code, out } = await runUpgrade(["--no-verify"]);
    expect(code).toBe(0);
    expect(out).toContain("✅ Snapshot:");
    const snapshotPath = out.match(/✅ Snapshot: (\S+)/)?.[1];
    expect(snapshotPath).toBeDefined();
    expect(existsSync(snapshotPath!)).toBe(true);
    expect(fixture.events).toEqual(["stop", "snapshot-restart"]);
    expect(out).not.toContain(optOutLines[0]);
    expect(out).not.toContain(optOutLines[1]);
  });

  test("no engine change keeps the ordinary nudge", async () => {
    const fixture = await prepareWithRestart();
    const packageDir = join(fixture.root, "package");
    mkdirSync(join(packageDir, "node_modules", "harper"), { recursive: true });
    writeFileSync(join(packageDir, "node_modules", "harper", "package.json"), JSON.stringify({ name: "harper", version: "4.7.0" }));
    const before = snapshotEntries();
    const { code, out } = await runUpgrade(["--no-verify"]);
    expect(code).toBe(0);
    expect(out).toContain("No pre-upgrade snapshot will be taken.");
    expect(snapshotEntries()).toEqual(before);
    expect(fixture.events).toEqual([]);
    expect(out).not.toContain(optOutLines[0]);
    expect(out).not.toContain(optOutLines[1]);
  });

  test.each([
    ["without the option", [], "Harper engine version changing (4.6.0 → 4.7.0) — snapshotting data before upgrade..."],
    ["with the option", ["--no-engine-snapshot"], null],
    ["with --snapshot beside the option", ["--snapshot", "--no-engine-snapshot"], "Snapshotting data before upgrade..."],
  ])("a known engine change from 4.6.0 to 4.7.0, %s", async (_label, args, announced) => {
    const fixture = await prepareWithRestart();
    installGlobally(fixture, PREVIOUS);
    const before = snapshotEntries();
    const { code, out, lines } = await runUpgrade(["--no-verify", ...args]);
    const archive = out.match(/✅ Snapshot: (\S+)/)?.[1];
    expect(code).toBe(0);
    expect(out).not.toContain("may change");
    if (announced) {
      expect(archive).toBeDefined();
      expect(before).not.toContain(basename(archive!));
      expect(snapshotEntries()).toContain(basename(archive!));
      expect(lines).toContain(`\n${announced}`);
      expect(fixture.events).toEqual(["stop", "snapshot-restart"]);
      expect(warning(lines)).toEqual([]);
    } else {
      expect(archive).toBeUndefined();
      expect(snapshotEntries()).toEqual(before);
      expect(fixture.events).toEqual([]);
      expect(warning(lines)).toEqual(knownOptOutLines);
    }
  });

  test("an unknown target with the option prints the short registry sentence and the may-change line", async () => {
    const fixture = await prepareWithRestart();
    const harperDir = join(fixture.root, "package", "node_modules", "harper");
    mkdirSync(harperDir, { recursive: true });
    writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: "4.6.0" }));
    registryDependencies = {};
    try {
      const { code, out, lines } = await runUpgrade(["--no-verify", "--no-engine-snapshot"]);
      expect(code).toBe(0);
      expect(out).toContain("Could not determine the target Harper version from the npm registry.");
      expect(out).not.toContain("forcing a pre-upgrade snapshot");
      expect(warning(lines)).toEqual([
        "The Harper engine version may change (4.6.0 → unknown); no snapshot is taken because --no-engine-snapshot was passed.",
        optOutLines[1],
      ]);
      expect(out).not.toContain("✅ Snapshot:");
    } finally {
      registryDependencies = { harper: "4.7.0" };
    }
  });

  test("the same unknown target without the option still snapshots and keeps the precaution sentence", async () => {
    const fixture = await prepareWithRestart();
    const harperDir = join(fixture.root, "package", "node_modules", "harper");
    mkdirSync(harperDir, { recursive: true });
    writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: "4.6.0" }));
    registryDependencies = {};
    try {
      const { code, out } = await runUpgrade(["--no-verify"]);
      expect(code).toBe(0);
      expect(out).toContain("forcing a pre-upgrade snapshot as a precaution");
      expect(out).toContain("✅ Snapshot:");
      expect(out).not.toContain("may change");
    } finally {
      registryDependencies = { harper: "4.7.0" };
    }
  });

  test("the same unknown target with --snapshot beside the option still snapshots and keeps the precaution sentence", async () => {
    const fixture = await prepareWithRestart();
    const harperDir = join(fixture.root, "package", "node_modules", "harper");
    mkdirSync(harperDir, { recursive: true });
    writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: "4.6.0" }));
    registryDependencies = {};
    try {
      const { code, out } = await runUpgrade(["--no-verify", "--snapshot", "--no-engine-snapshot"]);
      expect(code).toBe(0);
      expect(out).toContain("forcing a pre-upgrade snapshot as a precaution");
      expect(out).toContain("✅ Snapshot:");
      expect(out).not.toContain("no snapshot is taken");
    } finally {
      registryDependencies = { harper: "4.7.0" };
    }
  });

  test("after a failed restart the rollback is refused before the package or the data is replaced", async () => {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, PREVIOUS);
    const installs: string[] = [];
    rebindCli({ runPackageInstall: (spec: string) => { installs.push(spec); writePackage(packageDir, UPGRADED); } });
    const before = dataFiles(fixture.dataDir);
    const { code, out, lines } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain(`restart failed: ${START_ERROR}`);
    expect(refusal(lines)).toEqual(cannotRollBack(fixture.dataDir, "changed (4.6.0 → 4.7.0)", { version: "0.54.2" }));
    expect(out).not.toContain("Rolling back");
    expect(out).not.toContain("NOT running");
    expect(out).not.toContain("snapshot restored");
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2"]);
    expect(dataFiles(fixture.dataDir)).toEqual(before);
    expect(readdirSync(fixture.root).sort()).toEqual(["data", "npm"]);
    expect(fixture.events).toEqual(["restart"]);
    expect(restartCalls).toBe(1);
  });

  test("a previous version that the registry reports deprecated is refused before the missing snapshot is", async () => {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, PREVIOUS);
    rebindCli({ runPackageInstall: () => { writePackage(packageDir, UPGRADED); } });
    const before = dataFiles(fixture.dataDir);
    previousDeprecated = "broken release";
    try {
      const { code, out } = await runUpgrade(["--no-engine-snapshot"]);
      expect(code).toBe(1);
      expect(out).toContain("broken release");
      expect(out).toContain("Not rolling back");
      expect(out).not.toContain("Cannot roll back");
      expect(dataFiles(fixture.dataDir)).toEqual(before);
    } finally {
      previousDeprecated = undefined;
    }
  });

  /**
   * One upgrade whose restart succeeds and whose verification fails. The installer
   * leaves `after` in the package folder, then throws when `installFails` is set.
   */
  async function failVerification(before: PackageParts, after: PackageParts, installFails: boolean) {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, before);
    const installs: string[] = [];
    rebindCli({
      runPackageInstall: (spec: string) => {
        installs.push(spec);
        writePackage(packageDir, after);
        if (installFails) throw new Error("installer failed");
      },
      restartAfterUpgrade: async () => { fixture.events.push("restart"); },
      verifyAuthedGet: async () => { throw new Error("no answer"); },
    });
    const data = dataFiles(fixture.dataDir);
    const { code, out, lines } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain("post-restart verification failed");
    expect(out).not.toContain("Rolling back");
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2"]);
    expect(dataFiles(fixture.dataDir)).toEqual(data);
    expect(readdirSync(fixture.root).sort()).toEqual(["data", "npm"]);
    expect(fixture.events).toEqual(["restart"]);
    return { fixture, packageDir, out, printed: refusal(lines) };
  }

  test.each([
    ["reported success", false],
    ["failed", true],
  ])("an unchanged package on disk means nothing to roll back when the installer %s", async (_label, installFails) => {
    const { fixture, out, printed } = await failVerification(PREVIOUS, PREVIOUS, installFails);
    expect(printed).toEqual(nothingToRollBack(fixture.dataDir));
    expect(out).not.toContain("flair backup");
  });

  test.each([
    ["reported success", false],
    ["failed after the replacement", true],
  ])("a replaced package on disk is named when the installer %s", async (_label, installFails) => {
    const { fixture, printed } = await failVerification(PREVIOUS, UPGRADED, installFails);
    expect(printed).toEqual(cannotRollBack(fixture.dataDir, "changed (4.6.0 → 4.7.0)", { version: "0.54.2" }));
  });

  test("a missing package is reported as an installed version that could not be read", async () => {
    const { fixture, packageDir, printed } = await failVerification(PREVIOUS, {}, true);
    expect(printed).toEqual(cannotRollBack(fixture.dataDir, "may have changed (4.6.0 → 4.7.0)", {
      unreadable: `no dist/cli.js at ${join(packageDir, "dist", "cli.js")}`,
    }));
  });

  test("a half replaced package without dist/cli.js is reported as unreadable", async () => {
    const { fixture, packageDir, printed } = await failVerification(PREVIOUS, { version: "0.54.1", harper: "4.6.0" }, true);
    expect(printed).toEqual(cannotRollBack(fixture.dataDir, "may have changed (4.6.0 → 4.7.0)", {
      unreadable: `no dist/cli.js at ${join(packageDir, "dist", "cli.js")}`,
    }));
  });

  test("a half replaced package without package.json is reported as unreadable", async () => {
    const { packageDir, out, printed } = await failVerification(PREVIOUS, { cli: true, harper: "4.6.0" }, true);
    expect(printed[0]).toContain("Cannot roll back: the Harper engine version may have changed (4.6.0 → 4.7.0)");
    expect(printed[2]).toContain(`The installed version of @tpsdev-ai/flair could not be read: could not read ${join(packageDir, "package.json")}: `);
    expect(printed[5]).toBe("   1. Go on to 0.54.2: resolve the failure above, install it, then: flair restart");
    expect(out).not.toContain("Nothing to roll back");
  });

  test.each([
    ["with the new Harper", { ...PREVIOUS, harper: "4.7.0" }, "changed (4.6.0 → 4.7.0)"],
    ["without Harper", { version: "0.54.1", cli: true }, "may have changed (4.6.0 → 4.7.0)"],
  ] satisfies Array<[string, PackageParts, string]>)("the previous Flair %s on disk is not called nothing to roll back", async (_label, after, engine) => {
    const { fixture, printed } = await failVerification(PREVIOUS, after, true);
    expect(printed).toEqual(cannotRollBack(fixture.dataDir, engine, { version: "0.54.1" }));
  });

  test.each([
    ["an unknown target and an unchanged Harper", "4.6.0", {}, "4.6.0", "may have changed (4.6.0 → ?)"],
    ["an unknown target and a changed Harper", "4.6.0", {}, "4.7.0", "changed (4.6.0 → 4.7.0)"],
    ["an unknown previous Harper", undefined, { harper: "4.7.0" }, "4.7.0", "may have changed (? → ?)"],
  ] satisfies Array<[string, string | undefined, Record<string, string>, string, string]>)("the refusal says what is known about the engine: %s", async (_label, harperBefore, declared, harperAfter, engine) => {
    registryDependencies = declared;
    try {
      const { fixture, printed } = await failVerification(
        { version: "0.54.1", cli: true, harper: harperBefore },
        { version: "0.54.2", cli: true, harper: harperAfter },
        false,
      );
      expect(printed).toEqual(cannotRollBack(fixture.dataDir, engine, { version: "0.54.2" }));
    } finally {
      registryDependencies = { harper: "4.7.0" };
    }
  });

  test("an unchanged package folder is nothing to roll back when the version check reported another version", async () => {
    const elsewhere: PackageParts = { ...PREVIOUS, version: "0.54.0" };
    const { fixture, out, printed } = await failVerification(elsewhere, elsewhere, true);
    const [headline, ...rest] = nothingToRollBack(fixture.dataDir);
    expect(printed).toEqual([
      headline!.replace("flair@0.54.1", "flair@0.54.0"),
      "   The version check before this upgrade reported 0.54.1, so the flair command may belong to another installation.",
      ...rest,
    ]);
    expect(out).not.toContain("flair backup");
  });

  test("a package folder that now holds the reported version, but did not before, is not called nothing to roll back", async () => {
    const { fixture, packageDir, printed } = await failVerification({ ...PREVIOUS, version: "0.54.0" }, PREVIOUS, true);
    expect(printed).toEqual(cannotRollBackElsewhere(packageDir, "0.54.0",
      fixture.dataDir, "may have changed (4.6.0 → 4.7.0)", { version: "0.54.1" }));
  });

  test("a previous package that lacked dist/cli.js is not called nothing to roll back", async () => {
    // Its manifest and its Harper metadata were readable.
    const { fixture, packageDir, printed } = await failVerification({ version: "0.54.1", harper: "4.6.0" }, PREVIOUS, true);
    expect(printed).toEqual(cannotRollBackElsewhere(packageDir, null,
      fixture.dataDir, "may have changed (4.6.0 → 4.7.0)", { version: "0.54.1" }));
  });

  test("an unchanged Flair without a readable Harper is not called nothing to roll back", async () => {
    const bare: PackageParts = { version: "0.54.1", cli: true };
    const { fixture, printed } = await failVerification(bare, bare, true);
    expect(printed).toEqual(cannotRollBack(fixture.dataDir, "may have changed (? → ?)", { version: "0.54.1" }));
  });

  test("the refusal leaves the new plain tree, the previous one and the data where they are", async () => {
    const fixture = await prepareDataRollback();
    const tree = join(fixture.root, "tree");
    writePackage(tree, PREVIOUS);
    const data = dataFiles(fixture.dataDir);
    expect(Object.keys(data).sort()).toEqual(["config.yaml", join("database", "wal.bin")]);
    let previousDir = "";
    rebindCli({
      applyPlainTreeUpgrade: async (plan) => {
        previousDir = plan.previousDir;
        fs.renameSync(plan.treeDir, plan.previousDir);
        writePackage(plan.treeDir, UPGRADED);
      },
    });
    const { code, out, lines } = await runUpgrade(["--no-verify", "--no-engine-snapshot", "--tree", tree]);
    const versionIn = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
    expect(code).toBe(1);
    expect(refusal(lines)).toEqual(cannotRollBack(fixture.dataDir, "changed (4.6.0 → 4.7.0)", { version: "0.54.2" }));
    expect(out).not.toContain("restored previous tree");
    expect([versionIn(tree), versionIn(previousDir)]).toEqual(["0.54.2", "0.54.1"]);
    expect(dataFiles(fixture.dataDir)).toEqual(data);
    expect(readdirSync(fixture.root).sort()).toEqual(["data", "tree", basename(previousDir)].sort());
    expect(fixture.events).toEqual(["restart"]);
  });

  test("without a data directory before the upgrade the option does not stop a rollback", async () => {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, PREVIOUS);
    rmSync(fixture.dataDir, { recursive: true });
    const installs: string[] = [];
    rebindCli({
      runPackageInstall: (spec: string) => {
        installs.push(spec);
        writePackage(packageDir, installs.length === 1 ? UPGRADED : PREVIOUS);
      },
      restartAfterUpgrade: async () => {
        fixture.events.push("restart");
        mkdirSync(fixture.dataDir, { recursive: true });
      },
      // The authenticated verification request fails until the rollback; /Health answers successfully.
      verifyAuthedGet: async () => {
        if (installs.length < 2) throw new Error("no answer");
        return { version: "0.54.1" };
      },
    });
    const { code, out, lines } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain("post-restart verification failed");
    expect(refusal(lines)).toEqual([]);
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2", "@tpsdev-ai/flair@0.54.1"]);
    expect(fixture.events).toEqual(["restart", "restart"]);
    expect(out).toContain("was rolled back to @tpsdev-ai/flair@0.54.1 (running, verified)");
  });

  test("the same Harper before and after: the option does not stop a rollback over existing data", async () => {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, { ...PREVIOUS, harper: "4.7.0" });
    const data = dataFiles(fixture.dataDir);
    const before = snapshotEntries();
    const installs: string[] = [];
    rebindCli({
      runPackageInstall: (spec: string) => {
        installs.push(spec);
        writePackage(packageDir, installs.length === 1 ? UPGRADED : { ...PREVIOUS, harper: "4.7.0" });
      },
      restartAfterUpgrade: async () => {
        fixture.events.push("restart");
        if (installs.length < 2) throw new Error(START_ERROR);
      },
      verifyAuthedGet: async () => ({ version: "0.54.1" }),
    });
    const { code, out, lines } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain(`restart failed: ${START_ERROR}`);
    expect(refusal(lines)).toEqual([]);
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2", "@tpsdev-ai/flair@0.54.1"]);
    expect(fixture.events).toEqual(["restart", "restart"]);
    expect(out).toContain("was rolled back to @tpsdev-ai/flair@0.54.1 (running, verified)");
    expect(dataFiles(fixture.dataDir)).toEqual(data);
    expect(readdirSync(fixture.root).sort()).toEqual(["data", "npm"]);
    expect(snapshotEntries()).toEqual(before);
    expect(out).not.toContain("✅ Snapshot:");
  });

  /** A failed restart after a known engine change, with a snapshot because --snapshot stands beside the option. */
  async function rollBackWithSnapshot(afterUpgrade: (archives: string[]) => void) {
    const fixture = await prepareDataRollback();
    const packageDir = installGlobally(fixture, PREVIOUS);
    const before = snapshotEntries();
    const installs: string[] = [];
    rebindCli({
      runPackageInstall: (spec: string) => {
        installs.push(spec);
        writePackage(packageDir, installs.length === 1 ? UPGRADED : PREVIOUS);
        if (installs.length === 1) afterUpgrade(snapshotEntries().filter((name) => !before.includes(name)));
      },
    });
    const { code, out, lines } = await runUpgrade(["--snapshot", "--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(refusal(lines)).toEqual([]);
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2", "@tpsdev-ai/flair@0.54.1"]);
    return { fixture, out };
  }

  test("with --snapshot beside the option a rollback restores the snapshot and restarts", async () => {
    const validate = snapshotExtract.validateSnapshotArchive;
    const validations: Array<{ file: string; folders: string[] }> = [];
    const validateSpy = spyOn(snapshotExtract, "validateSnapshotArchive").mockImplementation(async (input) => {
      validations.push({ file: input.file, folders: readdirSync(dirname(input.targetDir)).sort() });
      return validate(input);
    });
    let archives: string[] = [];
    let rolledBack: Awaited<ReturnType<typeof rollBackWithSnapshot>>;
    try {
      rolledBack = await rollBackWithSnapshot((names) => { archives = names; });
    } finally {
      validateSpy.mockRestore();
    }
    const { fixture, out } = rolledBack;
    expect(archives).toHaveLength(1);
    // At the first validation the current data directory is there and no retained one is beside it.
    expect(validations[0]).toEqual({ file: join(SNAPSHOT_ROOT, archives[0]!), folders: ["data", "npm"] });
    expect(out).toContain("✅ snapshot restored");
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.snapshotFiles);
    expect(fixture.events).toEqual(["stop", "snapshot-restart", "restart", "stop", "confirm-stopped", "restart"]);
    expect(restartCalls).toBe(2);
  });

  test("an archive that is gone at the rollback stops it after the stop and before the data is moved", async () => {
    let removed: string[] = [];
    const { fixture, out } = await rollBackWithSnapshot((archives) => {
      removed = archives;
      for (const name of archives) rmSync(join(SNAPSHOT_ROOT, name));
    });
    expect(removed).toHaveLength(1);
    expect(out).toContain("refusing snapshot restore: could not stop and retain the current data: ");
    expect(out).toContain(removed[0]!);
    expect(out).toContain(`${fixture.dataDir} was not moved or replaced; no snapshot was restored.`);
    expect(out).not.toContain("Current data retained at:");
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.currentFiles());
    expect(readdirSync(fixture.root).sort()).toEqual(["data", "npm"]);
    expect(fixture.events).toEqual(["stop", "snapshot-restart", "restart", "stop", "confirm-stopped"]);
    expect(restartCalls).toBe(1);
  });

  test("a plain-tree rollback puts the saved tree back before it stops the instance and restores the snapshot", async () => {
    const fixture = await prepareDataRollback();
    const tree = join(fixture.root, "tree");
    writePackage(tree, PREVIOUS);
    const versionIn = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
    const atStop: string[] = [];
    const installs: string[] = [];
    let previousDir = "";
    rebindCli({
      applyPlainTreeUpgrade: async (plan) => {
        previousDir = plan.previousDir;
        fs.renameSync(plan.treeDir, plan.previousDir);
        writePackage(plan.treeDir, UPGRADED);
      },
      runPackageInstall: (spec: string) => { installs.push(spec); },
      stopFlairProcess: async () => {
        fixture.events.push("stop");
        atStop.push(versionIn(tree));
      },
      restartAfterUpgrade: async () => {
        fixture.events.push("restart");
        if (versionIn(tree) !== "0.54.1") throw new Error(START_ERROR);
      },
      verifyAuthedGet: async () => ({ version: "0.54.1" }),
    });
    const { code, out, lines } = await runUpgrade(["--tree", tree]);
    expect(code).toBe(1);
    expect(refusal(lines)).toEqual([]);
    expect(fixture.events).toEqual(["stop", "snapshot-restart", "restart", "stop", "confirm-stopped", "restart"]);
    // The first stop is for the snapshot, the second is the rollback's.
    expect(atStop).toEqual(["0.54.1", "0.54.1"]);
    expect(out).toContain(`✅ restored previous tree from ${previousDir}`);
    expect(readdirSync(fixture.root).filter((name) => name.startsWith("tree")).sort()).toEqual(["tree", "tree.upgrade-failed"]);
    expect(basename(previousDir)).toBe("tree.upgrade-prev");
    expect([versionIn(tree), versionIn(join(fixture.root, "tree.upgrade-failed"))]).toEqual(["0.54.1", "0.54.2"]);
    expect(out).toContain("✅ snapshot restored");
    expect(dataFiles(fixture.dataDir)).toEqual(fixture.snapshotFiles);
    expect(installs).toEqual([]);
    expect(out).toContain("was rolled back to @tpsdev-ai/flair@0.54.1 (running, verified)");
  });

  test("a plain tree that a failed swap left missing is reported as unreadable", async () => {
    const fixture = await prepareDataRollback();
    const tree = join(fixture.root, "tree");
    writePackage(tree, PREVIOUS);
    // The other package folder on this host must not answer for the tree.
    writePackage(join(fixture.root, "package"), PREVIOUS);
    const data = dataFiles(fixture.dataDir);
    rebindCli({
      applyPlainTreeUpgrade: async (plan) => {
        fs.renameSync(plan.treeDir, plan.previousDir);
        throw new Error("could not move staged tree into place");
      },
      restartAfterUpgrade: async () => { fixture.events.push("restart"); },
      verifyAuthedGet: async () => { throw new Error("no answer"); },
    });
    const { code, lines } = await runUpgrade(["--no-engine-snapshot", "--tree", tree]);
    expect(code).toBe(1);
    expect(refusal(lines)).toEqual(cannotRollBack(fixture.dataDir, "may have changed (4.6.0 → 4.7.0)", {
      unreadable: `no dist/cli.js at ${join(tree, "dist", "cli.js")}`,
    }));
    expect(dataFiles(fixture.dataDir)).toEqual(data);
    expect(readdirSync(fixture.root).filter((name) => name.startsWith("data"))).toEqual(["data"]);
    expect(fixture.events).toEqual(["restart"]);
  });
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const key of Object.keys(process.env)) if (!(key in SAVED_ENV)) delete process.env[key];
  Object.assign(process.env, SAVED_ENV);
  rmSync(TEST_HOME, { recursive: true, force: true });
});
