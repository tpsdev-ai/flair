/**
 * harper-lifecycle-version-pin-3489.test.ts — flair#3489 slice 1: the two-version
 * lane's pin. `FLAIR_TEST_HARPER_BIN_DIR` supplies the default install root;
 * with either env set, startHarper refuses a missing or empty expectation, an
 * empty bin dir, a missing binary, a binary whose owning manifest is not a
 * harper package, a version other than `FLAIR_TEST_EXPECT_HARPER_VERSION`, and
 * external-server mode as captured when the module loaded; and with a relative
 * install root it spawns the binary it checked, not one resolved under the
 * component dir, at install and at run. No real Harper is spawned: the
 * refusals happen before the install spawn, and the relative-root case runs a
 * fake binary that records each spawn and exits at run.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARPER_BIN_DIR_ENV,
  HARPER_EXPECT_VERSION_ENV,
  assertHarperVersionExpectation,
  resolvedHarperVersion,
  startHarper,
} from "../helpers/harper-lifecycle";

const root = mkdtempSync(join(tmpdir(), "flair-3489-version-pin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fake install root: a harper binary file and its package's manifest (`pkgName`, `version`). */
function installRoot(name: string, version: string, opts: { pkgName?: string; bin?: boolean; binSource?: string } = {}): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "node_modules", "harper", "dist", "bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "harper", "package.json"), JSON.stringify({ name: opts.pkgName ?? "harper", version }));
  if (opts.bin !== false) writeFileSync(join(dir, "node_modules", "harper", "dist", "bin", "harper.js"), opts.binSource ?? "");
  return dir;
}

/**
 * A fake harper binary that appends its verb to `calls.log` in its own install
 * root, then succeeds at `install` and exits 7 at `run`, so startHarper makes
 * both spawns and stops at startup.
 */
const RECORDING_BIN = [
  'const { appendFileSync } = require("node:fs");',
  'const { join } = require("node:path");',
  'appendFileSync(join(__dirname, "..", "..", "..", "..", "calls.log"), process.argv[2] + "\\n");',
  'process.exit(process.argv[2] === "install" ? 0 : 7);',
  "",
].join("\n");

const binOf = (dir: string) => join(dir, "node_modules", "harper", "dist", "bin", "harper.js");
const LIFECYCLE = join(import.meta.dir, "..", "helpers", "harper-lifecycle.ts");
const OTHER_VERSION = "9.9.9";

describe("assertHarperVersionExpectation", () => {
  test("resolves the version from the harper manifest owning the bin", () => {
    expect(resolvedHarperVersion(binOf(installRoot("resolved", "5.3.6")))).toBe("5.3.6");
  });

  test("accepts a matching version, and does nothing with neither env set", () => {
    const bin = binOf(installRoot("match", "5.3.6"));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, undefined)).not.toThrow();
    expect(() => assertHarperVersionExpectation(bin, {
      [HARPER_EXPECT_VERSION_ENV]: "5.3.6",
      [HARPER_BIN_DIR_ENV]: join(root, "match"),
    }, undefined)).not.toThrow();
    expect(() => assertHarperVersionExpectation(binOf(join(root, "absent")), {}, undefined)).not.toThrow();
  });

  test("refuses a missing or empty expectation and an empty bin dir", () => {
    const bin = binOf(installRoot("expectation", "5.3.6"));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_BIN_DIR_ENV]: join(root, "expectation") }, undefined))
      .toThrow(`${HARPER_EXPECT_VERSION_ENV} is missing while ${HARPER_BIN_DIR_ENV} is set`);
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "" }, undefined))
      .toThrow(`${HARPER_EXPECT_VERSION_ENV} is set but empty`);
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6", [HARPER_BIN_DIR_ENV]: "" }, undefined))
      .toThrow(`${HARPER_BIN_DIR_ENV} is empty`);
  });

  test("refuses a missing binary, even under a flair manifest that declares the expected version", () => {
    const checkout = join(root, "checkout-without-harper");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "@tpsdev-ai/flair", version: "0.64.0" }));
    expect(() => assertHarperVersionExpectation(binOf(checkout), { [HARPER_EXPECT_VERSION_ENV]: "0.64.0" }, undefined))
      .toThrow("harper binary not found");
    expect(() => assertHarperVersionExpectation(binOf(installRoot("no-bin", "5.3.6", { bin: false })), { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, undefined))
      .toThrow("harper binary not found");
  });

  test("refuses a binary whose owning manifest is not a harper package", () => {
    const bin = binOf(installRoot("unrelated", "5.3.6", { pkgName: "@tpsdev-ai/flair" }));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, undefined))
      .toThrow("not a harper package");
    expect(resolvedHarperVersion(bin)).toBeNull();
  });

  test("refuses a mismatched version, naming both", () => {
    const bin = binOf(installRoot("mismatch", OTHER_VERSION));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, undefined))
      .toThrow(/5\.3\.6/);
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, undefined))
      .toThrow(/9\.9\.9/);
  });

  test("refuses external-server mode from the dispatch snapshot, not the current env", () => {
    const bin = binOf(installRoot("external", "5.3.6"));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }, "http://127.0.0.1:1"))
      .toThrow(/external-server mode/);
    expect(() => assertHarperVersionExpectation(bin, {
      [HARPER_EXPECT_VERSION_ENV]: "5.3.6",
      HARPER_HTTP_URL: "http://127.0.0.1:1",
    }, undefined)).not.toThrow();
  });
});

describe("startHarper wiring", () => {
  test("uses FLAIR_TEST_HARPER_BIN_DIR as the default root and refuses the mismatch", async () => {
    const envDir = installRoot("env-default", OTHER_VERSION);
    const explicitDir = installRoot("explicit", "8.8.8");
    const saved = process.env[HARPER_BIN_DIR_ENV];
    const savedExpect = process.env[HARPER_EXPECT_VERSION_ENV];
    process.env[HARPER_BIN_DIR_ENV] = envDir;
    process.env[HARPER_EXPECT_VERSION_ENV] = "5.3.6";
    try {
      await expect(startHarper({ cwd: root })).rejects.toThrow(/9\.9\.9/);
      // An explicit option still wins over the env default.
      await expect(startHarper({ cwd: root, harperBinDir: explicitDir })).rejects.toThrow(/8\.8\.8/);
    } finally {
      if (saved === undefined) delete process.env[HARPER_BIN_DIR_ENV];
      else process.env[HARPER_BIN_DIR_ENV] = saved;
      if (savedExpect === undefined) delete process.env[HARPER_EXPECT_VERSION_ENV];
      else process.env[HARPER_EXPECT_VERSION_ENV] = savedExpect;
    }
  }, 30_000);

  test("both spawns run the binary it validated when the install root is relative and the component dir holds another harper", () => {
    // The parent process runs in `parent` (harper 5.4.6); the component dir
    // holds harper 5.3.6. FLAIR_TEST_HARPER_BIN_DIR="." is relative, so a path
    // checked in the parent and resolved again under the spawns' cwd would
    // validate 5.4.6 and run 5.3.6.
    const parent = installRoot("relative-parent", "5.4.6", { binSource: RECORDING_BIN });
    const component = installRoot("relative-component", "5.3.6", { binSource: RECORDING_BIN });
    const script = join(root, "relative-root-probe.mjs");
    writeFileSync(script, [
      "const { startHarper } = await import(process.argv[2]);",
      "try { await startHarper({ cwd: process.argv[3], socketOwnerToolOnPath: () => true }); console.log('STARTED'); }",
      "catch (error) { console.log('REFUSED ' + error.message); }",
      "process.exit(0);",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = { ...process.env, [HARPER_BIN_DIR_ENV]: ".", [HARPER_EXPECT_VERSION_ENV]: "5.4.6" };
    delete env.HARPER_HTTP_URL;
    const result = spawnSync(process.execPath, [script, LIFECYCLE, component], { cwd: parent, encoding: "utf8", timeout: 30_000, env });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("REFUSED Harper exited during startup (code=7");
    expect(readFileSync(join(parent, "calls.log"), "utf8")).toBe("install\nrun\n");
    expect(existsSync(join(component, "calls.log"))).toBe(false);
  }, 40_000);

  test("refuses external-server mode set at import even after the env var is deleted", () => {
    // HARPER_HTTP_URL is read once, when the lifecycle module loads; a fresh
    // process loads it with the URL set, deletes the var, then calls startHarper.
    const script = join(root, "external-snapshot-probe.mjs");
    writeFileSync(script, [
      "const { startHarper } = await import(process.argv[2]);",
      "delete process.env.HARPER_HTTP_URL;",
      "try { await startHarper({ cwd: process.argv[3] }); console.log('STARTED'); }",
      "catch (error) { console.log('REFUSED ' + error.message); }",
      "process.exit(0);",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = { ...process.env, HARPER_HTTP_URL: "http://127.0.0.1:1", [HARPER_EXPECT_VERSION_ENV]: "5.3.6" };
    delete env[HARPER_BIN_DIR_ENV];
    const result = spawnSync(process.execPath, [script, LIFECYCLE, root], { encoding: "utf8", timeout: 30_000, env });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("REFUSED [harper-lifecycle] refused external-server mode");
  }, 40_000);
});
