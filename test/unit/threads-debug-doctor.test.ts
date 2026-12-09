/**
 * threads-debug-doctor.test.ts — the `flair doctor` thread-debugger check
 * (src/lib/threads-debug-doctor.ts).
 *
 * The check reads `threads.debug` from the instance's saved
 * `<dataDir>/harper-config.yaml`: `true` fails and names the file plus the
 * remedy, `false` or an absent key passes, and an unreadable file is reported
 * as unverified rather than failed. `--fix` rewrites only that value.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixThreadsDebug,
  readThreadsDebug,
  threadsDebugCheck,
  threadsDebugConfigPath,
} from "../../src/lib/threads-debug-doctor.ts";

const dirs: string[] = [];

function fixture(config?: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "threads-debug-"));
  dirs.push(dir);
  const file = threadsDebugConfigPath(dir);
  if (config !== undefined) writeFileSync(file, config, "utf-8");
  return { dir, file };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readThreadsDebug and threadsDebugCheck", () => {
  test("threads.debug: true reads as true and fails, naming the file and the remedy", () => {
    const { dir, file } = fixture("rootPath: /fixture\nthreads:\n  count: null\n  debug: true\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: true });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.remedy).toContain("flair doctor --fix");
    expect(check.remedy).toContain("a restart applies it");
  });

  test("threads.debug: false reads as false and passes", () => {
    const { dir, file } = fixture("rootPath: /fixture\nthreads:\n  debug: false\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: false });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain(file);
  });

  test("an absent threads.debug passes", () => {
    const { dir } = fixture("rootPath: /fixture\nhttp:\n  port: 9926\nthreads:\n  count: null\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: undefined });
    expect(threadsDebugCheck(dir).status).toBe("ok");
  });

  test("a missing file and an unreadable file are unverified warnings, never failures", () => {
    const missing = fixture();
    const missingCheck = threadsDebugCheck(missing.dir);
    expect(missingCheck.status).toBe("warn");
    expect(missingCheck.detail).toContain("unverified");

    // A dangling symlink fails readFileSync for every uid, root included.
    const broken = fixture();
    const target = join(broken.dir, "gone.yaml");
    rmSync(broken.file, { force: true });
    symlinkSync(target, broken.file);
    const brokenCheck = threadsDebugCheck(broken.dir);
    expect(brokenCheck.status).toBe("warn");
    expect(brokenCheck.detail).toContain("unverified");
  });
});

describe("fixThreadsDebug", () => {
  test("sets threads.debug to false and changes nothing else in the file", () => {
    const before = [
      "# Harper configuration",
      "rootPath: /fixture/data",
      "http:",
      "  port: 9926",
      "threads:",
      "  count: null",
      "  debug: true",
      "  preload: null",
      "authentication:",
      "  authorizeLocal: false",
      "",
    ].join("\n");
    const { dir, file } = fixture(before);

    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(fix.message).toContain("a restart applies it");
    expect(readFileSync(file, "utf-8")).toBe(before.replace("  debug: true", "  debug: false"));
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: false });
    expect(threadsDebugCheck(dir).status).toBe("ok");
  });

  test("does not write when threads.debug is already false, and does not create a missing file", () => {
    const off = "threads:\n  debug: false\n";
    const { dir, file } = fixture(off);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(off);

    const missing = fixture();
    const missingFix = fixThreadsDebug(missing.dir);
    expect(missingFix.changed).toBe(false);
    expect(missingFix.error).toBe("unreadable");
  });
});
