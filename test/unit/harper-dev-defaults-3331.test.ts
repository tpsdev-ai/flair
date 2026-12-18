// flair#3331 — the keys Harper's development install mode returns through
// applyInstallModeDefaults({}, "dev") are set by the configuration flair writes
// or named in an explicit keep-list, so a new development default in a Harper
// upgrade fails here instead of shipping.
//
// The defaults are read from the installed Harper package and passed through
// uncoveredDevDefaults() as a value, so a mutation can inject a key without
// touching node_modules.
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { KEPT_HARPER_DEV_DEFAULTS, MANAGED_HARPER_CONFIG } from "../../src/lib/harper-managed-config.ts";

const require = createRequire(import.meta.url);
const harperDist = dirname(require.resolve("harper"));
const { applyInstallModeDefaults } = require(join(harperDist, "utility", "install", "installer.js")) as {
  applyInstallModeDefaults: (args: Record<string, unknown>, defaultsMode: string) => Record<string, unknown>;
};

/**
 * The configuration keys the managed payload pins, in nested form. The bind
 * values are placeholders: each site computes them for its own instance.
 */
const FLAIR_PAYLOAD: Record<string, unknown> = {
  http: { port: 0, cors: true, corsAccessList: [] },
  operationsApi: { network: { port: 0, cors: true } },
  ...MANAGED_HARPER_CONFIG,
  authentication: { authorizeLocal: false, enableSessions: true },
};

/** Flattened Harper config names (`http_corsAccessList`) for a nested object. */
function flattenedKeys(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
    const path = prefix ? `${prefix}_${key}` : key;
    return entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? flattenedKeys(entry, path)
      : [path];
  });
}

/** Development defaults that are neither pinned by flair nor named in the keep-list. */
function uncoveredDevDefaults(devDefaults: Record<string, unknown>): string[] {
  const pinned = new Set(flattenedKeys(FLAIR_PAYLOAD));
  const kept = new Set(KEPT_HARPER_DEV_DEFAULTS.map((entry) => entry.key));
  return Object.keys(devDefaults)
    .filter((key) => !pinned.has(key) && !kept.has(key))
    .sort();
}

describe("Harper development install defaults (flair#3331)", () => {
  test("each development default is pinned by flair or named in the keep-list", () => {
    const devDefaults = applyInstallModeDefaults({}, "dev");
    // Read from the installed package: a new development default shows up here.
    expect(devDefaults.threads_debug).toBe(true);
    expect(uncoveredDevDefaults(devDefaults)).toEqual([]);
    // Flair does not manage Harper's applications directory: the install value stays.
    expect(flattenedKeys(MANAGED_HARPER_CONFIG)).not.toContain("applications_allowedDirectory");
  });

  test("a development default outside both sets is reported", () => {
    const devDefaults = { ...applyInstallModeDefaults({}, "dev"), added_by_a_harper_upgrade: true };
    expect(uncoveredDevDefaults(devDefaults)).toEqual(["added_by_a_harper_upgrade"]);
  });
});
