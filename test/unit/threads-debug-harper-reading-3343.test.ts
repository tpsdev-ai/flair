/**
 * threads-debug-harper-reading-3343.test.ts — reads the thread-debugger
 * spellings with Harper's own config loader and validator, and compares each
 * with flair's doctor verdict.
 *
 * Harper's package exports map exposes only ".", so its config modules load by
 * resolved file path under the installed package root.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { threadsDebugCheck, threadsDebugConfigPath } from "../../src/lib/threads-debug-doctor.ts";

const require = createRequire(import.meta.url);
const harperDist = dirname(require.resolve("harper"));
const configUtilsUrl = pathToFileURL(join(harperDist, "config", "configUtils.js")).href;
const configValidatorUrl = pathToFileURL(join(harperDist, "validation", "configValidator.js")).href;

interface HarperConfigUtils {
  parseYamlDoc(filePath: string): { toJSON(): unknown };
  flattenConfig(obj: Record<string, unknown>): Record<string, unknown>;
}

interface HarperConfigValidator {
  configValidator(configJson: Record<string, unknown>, skipFsValidation?: boolean): { error?: unknown };
}

const harperConfigUtils = (await import(configUtilsUrl)) as HarperConfigUtils;
const harperValidator = (await import(configValidatorUrl)) as HarperConfigValidator;
const defaultConfig = readFileSync(join(harperDist, "..", "static", "defaultConfig.yaml"), "utf-8");

const dirs: string[] = [];

function fixture(config: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "threads-debug-harper-"));
  dirs.push(dir);
  const file = threadsDebugConfigPath(dir);
  writeFileSync(file, config, "utf-8");
  return { dir, file };
}

function harperThreadsDebug(file: string): unknown {
  const parsed = harperConfigUtils.parseYamlDoc(file).toJSON() as Record<string, unknown>;
  return harperConfigUtils.flattenConfig(parsed).threads_debug;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Harper's loader and flair doctor on the same file", () => {
  const rows: Array<{ name: string; config: string; harper: boolean; doctor: "fail" | "ok" }> = [
    {
      name: "a top-level threads_debug after threads.debug false reads as true and doctor fails",
      config: "threads:\n  count: 1\n  debug: false\nthreads_debug: true\n",
      harper: true,
      doctor: "fail",
    },
    {
      name: "a top-level threads_debug before threads.debug false reads as false and doctor still fails",
      config: "threads_debug: true\nthreads:\n  count: 1\n  debug: false\n",
      harper: false,
      doctor: "fail",
    },
    {
      name: "an upper-case THREADS_DEBUG reads as true and doctor fails",
      config: "THREADS_DEBUG: true\n",
      harper: true,
      doctor: "fail",
    },
    {
      name: "a case-varied Threads section with Debug reads as true and doctor fails",
      config: "Threads:\n  Debug: true\n",
      harper: true,
      doctor: "fail",
    },
    {
      name: "a case-varied DEBUG key inside the threads section reads as true and doctor fails",
      config: "threads:\n  DEBUG: true\n",
      harper: true,
      doctor: "fail",
    },
    {
      name: "threads.debug false with a top-level threads_debug false reads as false and doctor passes",
      config: "threads:\n  debug: false\nthreads_debug: false\n",
      harper: false,
      doctor: "ok",
    },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const { dir, file } = fixture(row.config);
      expect(harperThreadsDebug(file)).toBe(row.harper);
      expect(threadsDebugCheck(dir).status).toBe(row.doctor);
    });
  }
});

describe("Harper's validator accepts the file and the flattened setting", () => {
  const spellings: Array<{ name: string; config: string }> = [
    { name: "a top-level threads_debug: true", config: "threads:\n  count: 1\n  debug: false\nthreads_debug: true\n" },
    { name: "an upper-case THREADS_DEBUG: true", config: "THREADS_DEBUG: true\n" },
    { name: "a case-varied Threads section with Debug: true", config: "Threads:\n  Debug: true\n" },
    { name: "a case-varied Threads section with debug: true", config: "Threads:\n  debug: true\n" },
  ];

  function validateTemplate(template: string): { error: unknown; threadsDebug: unknown } {
    const dir = mkdtempSync(join(tmpdir(), "threads-debug-harper-"));
    dirs.push(dir);
    const file = threadsDebugConfigPath(dir);
    writeFileSync(file, template, "utf-8");
    const parsed = harperConfigUtils.parseYamlDoc(file).toJSON() as Record<string, unknown>;
    parsed.rootPath = dir;
    const result = harperValidator.configValidator(parsed, true);
    return { error: result.error, threadsDebug: harperConfigUtils.flattenConfig(parsed).threads_debug };
  }

  for (const spelling of spellings) {
    test(`${spelling.name} adds no validator error and reads as true`, () => {
      const result = validateTemplate(defaultConfig + spelling.config);
      expect(result.error ?? null).toBeNull();
      expect(result.threadsDebug).toBe(true);
    });
  }

  test("the template alone adds no validator error and reads as false", () => {
    const result = validateTemplate(defaultConfig);
    expect(result.error ?? null).toBeNull();
    expect(result.threadsDebug).toBe(false);
  });
});
