/**
 * Exercises the real upgrade command and real snapshot/rename/extract I/O.
 * Only HTTP transport, package installation, and daemon lifecycle are mocked;
 * no listener or installed service is needed. Run in its own Bun process.
 */
import { describe, test, expect, mock, spyOn, afterAll, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { DaemonEvidence } from "../../src/lib/daemon-liveness.ts";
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
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/Health") {
    if (healthRefused) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    return new Response("ok");
  }
  if (url.hostname !== "registry.npmjs.org") throw new Error(`Unexpected request: ${url}`);
  return Response.json({ name: "@tpsdev-ai/flair", version: url.pathname.endsWith("/0.54.1") ? "0.54.1" : "0.54.2", dependencies: registryDependencies });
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

  function snapshotEntries(): string[] {
    return existsSync(SNAPSHOT_ROOT) ? readdirSync(SNAPSHOT_ROOT) : [];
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
    const { code, out } = await runUpgrade(["--no-verify", "--no-engine-snapshot"]);
    expect(code).toBe(0);
    expect(out).not.toContain("✅ Snapshot:");
    expect(snapshotEntries()).toEqual(before);
    expect(fixture.events).toEqual([]);
    expect(out).toContain(optOutLines[0]);
    expect(out).toContain(optOutLines[1]);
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

  test("known installed and target versions are both named in the opt-out line", async () => {
    const fixture = await prepareWithRestart();
    const harperDir = join(fixture.root, "package", "node_modules", "harper");
    mkdirSync(harperDir, { recursive: true });
    writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: "4.6.0" }));
    const { code, out } = await runUpgrade(["--no-verify", "--no-engine-snapshot"]);
    expect(code).toBe(0);
    expect(out).toContain("Harper engine version changing (4.6.0 → 4.7.0); no snapshot is taken because --no-engine-snapshot was passed.");
    expect(out).not.toContain("may change");
  });

  test("an unknown target with the option prints the short registry sentence and the may-change line", async () => {
    const fixture = await prepareWithRestart();
    const harperDir = join(fixture.root, "package", "node_modules", "harper");
    mkdirSync(harperDir, { recursive: true });
    writeFileSync(join(harperDir, "package.json"), JSON.stringify({ name: "harper", version: "4.6.0" }));
    registryDependencies = {};
    try {
      const { code, out } = await runUpgrade(["--no-verify", "--no-engine-snapshot"]);
      expect(code).toBe(0);
      expect(out).toContain("Could not determine the target Harper version from the npm registry.");
      expect(out).not.toContain("forcing a pre-upgrade snapshot");
      expect(out).toContain("The Harper engine version may change (4.6.0 → unknown); no snapshot is taken because --no-engine-snapshot was passed.");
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

  test("a failed upgrade with the option refuses the rollback before it replaces the package or the data", async () => {
    const fixture = await prepareDataRollback();
    const installs: string[] = [];
    rebindCli({ runPackageInstall: (spec: string) => { installs.push(spec); } });
    const before = dataFiles(fixture.dataDir);
    const rootBefore = readdirSync(fixture.root);
    const { code, out } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain("Cannot roll back");
    expect(out).toContain("Nothing was rolled back: @tpsdev-ai/flair@0.54.2 stays installed");
    expect(out).toContain("A snapshot was skipped because --no-engine-snapshot was passed.");
    expect(out).toContain("Recovery options:");
    expect(out).toContain("1. Keep the installed version: resolve the failure above, then: flair restart");
    expect(out).toContain("2. Go back to 0.54.1: install it, and restore from a `flair backup` JSON export");
    expect(out).not.toContain("Rolling back");
    expect(out).not.toContain("NOT running");
    expect(out).not.toContain("snapshot restored");
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2"]);
    expect(dataFiles(fixture.dataDir)).toEqual(before);
    expect(readdirSync(fixture.root)).toEqual(rootBefore);
    expect(fixture.events).toEqual(["restart"]);
    expect(restartCalls).toBe(1);
  });

  test("after a failed installation and a failed verification there is nothing to roll back", async () => {
    const fixture = await prepareDataRollback();
    const installs: string[] = [];
    rebindCli({
      runPackageInstall: (spec: string) => {
        installs.push(spec);
        throw new Error("no such version");
      },
      restartAfterUpgrade: async () => { fixture.events.push("restart"); },
      verifyAuthedGet: async () => { throw new Error("no answer"); },
    });
    const before = dataFiles(fixture.dataDir);
    const { code, out } = await runUpgrade(["--no-engine-snapshot"]);
    expect(code).toBe(1);
    expect(out).toContain("post-restart verification failed");
    expect(out).toContain("there is nothing to roll back: @tpsdev-ai/flair@0.54.1 stays installed");
    expect(out).toContain("Resolve the failures above, then: flair restart");
    expect(out).not.toContain("new engine");
    expect(out).not.toContain("JSON export");
    expect(out).not.toContain("Rolling back");
    expect(installs).toEqual(["@tpsdev-ai/flair@0.54.2"]);
    expect(dataFiles(fixture.dataDir)).toEqual(before);
    expect(fixture.events).toEqual(["restart"]);
  });

  test("the same refusal leaves the new plain tree and the previous one where they are", async () => {
    const fixture = await prepareDataRollback();
    const tree = join(fixture.root, "package");
    const writeTree = (version: string) => {
      mkdirSync(join(tree, "dist"), { recursive: true });
      writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "@tpsdev-ai/flair", version }));
      writeFileSync(join(tree, "dist", "cli.js"), "#!/usr/bin/env node\n");
    };
    writeTree("0.54.1");
    let previousDir = "";
    rebindCli({
      applyPlainTreeUpgrade: async (plan) => {
        previousDir = plan.previousDir;
        fs.renameSync(plan.treeDir, plan.previousDir);
        writeTree("0.54.2");
      },
    });
    const { code, out } = await runUpgrade(["--no-verify", "--no-engine-snapshot", "--tree", tree]);
    const versionIn = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
    expect(code).toBe(1);
    expect(out).toContain("Nothing was rolled back: @tpsdev-ai/flair@0.54.2 stays installed");
    expect(out).not.toContain("restored previous tree");
    expect([versionIn(tree), versionIn(previousDir)]).toEqual(["0.54.2", "0.54.1"]);
    expect(fixture.events).toEqual(["restart"]);
  });
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const key of Object.keys(process.env)) if (!(key in SAVED_ENV)) delete process.env[key];
  Object.assign(process.env, SAVED_ENV);
  rmSync(TEST_HOME, { recursive: true, force: true });
});
