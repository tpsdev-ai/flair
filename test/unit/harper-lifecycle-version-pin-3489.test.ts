/**
 * harper-lifecycle-version-pin-3489.test.ts — flair#3489 slice 1: the two-version
 * lane's pin. `FLAIR_TEST_HARPER_BIN_DIR` supplies the default install root and
 * `FLAIR_TEST_EXPECT_HARPER_VERSION` makes startHarper refuse a mismatched
 * harper package and refuse external-server mode (whose version it cannot check).
 * No Harper is spawned: every refusal happens before the spawn.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

/** A fake install root whose harper package declares `version`. */
function installRoot(name: string, version: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "node_modules", "harper", "dist", "bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "harper", "package.json"), JSON.stringify({ name: "harper", version }));
  return dir;
}

const binOf = (dir: string) => join(dir, "node_modules", "harper", "dist", "bin", "harper.js");
const OTHER_VERSION = "9.9.9";

describe("assertHarperVersionExpectation", () => {
  test("resolves the version from the package above the bin", () => {
    expect(resolvedHarperVersion(binOf(installRoot("resolved", "5.3.6")))).toBe("5.3.6");
  });

  test("accepts a matching version and no expectation", () => {
    const bin = binOf(installRoot("match", "5.3.6"));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" })).not.toThrow();
    expect(() => assertHarperVersionExpectation(bin, {})).not.toThrow();
  });

  test("refuses a mismatched version, naming both", () => {
    const bin = binOf(installRoot("mismatch", OTHER_VERSION));
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }))
      .toThrow(/5\.3\.6/);
    expect(() => assertHarperVersionExpectation(bin, { [HARPER_EXPECT_VERSION_ENV]: "5.3.6" }))
      .toThrow(/9\.9\.9/);
  });

  test("refuses external-server mode under an expectation", () => {
    const bin = binOf(installRoot("external", "5.3.6"));
    expect(() => assertHarperVersionExpectation(bin, {
      [HARPER_EXPECT_VERSION_ENV]: "5.3.6",
      HARPER_HTTP_URL: "http://127.0.0.1:1",
    })).toThrow(/external-server mode/);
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

  test("refuses external-server mode before connecting", async () => {
    const savedExpect = process.env[HARPER_EXPECT_VERSION_ENV];
    const savedUrl = process.env.HARPER_HTTP_URL;
    process.env[HARPER_EXPECT_VERSION_ENV] = "5.3.6";
    process.env.HARPER_HTTP_URL = "http://127.0.0.1:1";
    try {
      await expect(startHarper({ cwd: root })).rejects.toThrow(/external-server mode/);
    } finally {
      if (savedExpect === undefined) delete process.env[HARPER_EXPECT_VERSION_ENV];
      else process.env[HARPER_EXPECT_VERSION_ENV] = savedExpect;
      if (savedUrl === undefined) delete process.env.HARPER_HTTP_URL;
      else process.env.HARPER_HTTP_URL = savedUrl;
    }
  }, 30_000);
});
