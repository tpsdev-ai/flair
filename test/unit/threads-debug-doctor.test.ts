/**
 * threads-debug-doctor.test.ts — the `flair doctor` thread-debugger check
 * (src/lib/threads-debug-doctor.ts).
 *
 * The check reads `threads.debug` from the instance's saved
 * `<dataDir>/harper-config.yaml`: OK only when the key is absent, null, or
 * boolean false; anything else present — `true`, a mapping, a string, a
 * number — fails and names the file. An unreadable or unparsable file is
 * unverified, never a fail. `--fix` rewrites only a direct-child `debug: true`
 * key in place; anything it cannot place is refused with the file's bytes
 * unchanged.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, closeSync, fchmodSync, fchownSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  fixThreadsDebug,
  readThreadsDebug,
  runThreadsDebugFix,
  setThreadsDebugFsForTests,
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
  setThreadsDebugFsForTests(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readThreadsDebug and threadsDebugCheck", () => {
  test("threads.debug: true reads as boolean true and fails, naming the file and the remedy", () => {
    const { dir, file } = fixture("rootPath: /fixture\nthreads:\n  count: null\n  debug: true\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: true } });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("sets threads.debug to true; run flair doctor --fix, then restart Flair");
    expect(check.detail).toContain("restart Flair to apply it unless the launch configuration sets threads.debug to another value");
  });

  test("threads.debug: false reads as boolean false and passes", () => {
    const { dir, file } = fixture("rootPath: /fixture\nthreads:\n  debug: false\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: false } });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain(file);
  });

  test("a file with no threads section reads threads.debug as absent and passes", () => {
    const { dir, file } = fixture("rootPath: /fixture\nhttp:\n  port: 9926\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "absent" } });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain(file);
  });

  test("an absent threads.debug passes", () => {
    const { dir } = fixture("rootPath: /fixture\nhttp:\n  port: 9926\nthreads:\n  count: null\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "absent" } });
    expect(threadsDebugCheck(dir).status).toBe("ok");
  });

  test("a null threads.debug passes", () => {
    const { dir } = fixture("threads:\n  debug: null\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "null" } });
    expect(threadsDebugCheck(dir).status).toBe("ok");
  });

  test("a mapping under debug: fails, never reads as absent", () => {
    const { dir, file } = fixture("threads:\n  debug:\n    port: 9229\n");
    const read = readThreadsDebug(dir);
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") expect(read.value.kind).toBe("other");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("a mapping");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
    expect(check.detail).not.toContain("flair doctor --fix");
  });

  test("a string under debug: fails, never reads as absent", () => {
    const { dir, file } = fixture("threads:\n  debug: \"true\"\n");
    const read = readThreadsDebug(dir);
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") expect(read.value.kind).toBe("other");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("a string");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
  });

  test("a number under debug: fails, never reads as absent", () => {
    const { dir, file } = fixture("threads:\n  debug: 9229\n");
    const read = readThreadsDebug(dir);
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") expect(read.value.kind).toBe("other");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("a number");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
  });

  test("a debug: true line inside a multi-line string gets the manual remedy, not --fix", () => {
    const { dir, file } = fixture("threads:\n  note: \"sample\n  debug: true\n  \"\n  debug: true\n");
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: true } });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("in a form flair doctor --fix does not edit; edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
    expect(check.detail).not.toContain("run flair doctor --fix");
    const before = readFileSync(file, "utf-8");
    expect(fixThreadsDebug(dir).changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("a list under debug: fails with the file and the manual remedy, never reads as absent", () => {
    const { dir, file } = fixture("threads:\n  debug: [true]\n");
    const read = readThreadsDebug(dir);
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") expect(read.value.kind).toBe("other");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("a list");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
    expect(check.detail).not.toContain("flair doctor --fix");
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
    expect(fix.message).toContain("a restart applies it unless the launch configuration sets threads.debug to another value");
    expect(readFileSync(file, "utf-8")).toBe(before.replace("  debug: true", "  debug: false"));
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: false } });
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

  test("an invalid YAML file is a warn, never an OK", () => {
    const { dir } = fixture("threads:\n  debug: [true\n");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("warn");
    expect(check.status).not.toBe("ok");
  });

  test("a scalar or a list document is unreadable, never a pass", () => {
    const scalar = fixture("just a string");
    expect(threadsDebugCheck(scalar.dir).status).toBe("warn");

    const list = fixture("- a\n- b\n");
    expect(threadsDebugCheck(list.dir).status).toBe("warn");
  });

  test("an inline threads: { debug: true } is refused with the file's bytes unchanged", () => {
    const before = "threads: { debug: true }\n";
    const { dir, file } = fixture(before);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("not-located");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("an inline threads: { debug: true } fails with a manual remedy, never --fix", () => {
    const { dir, file } = fixture("threads: { debug: true }\n");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("in a form flair doctor --fix does not edit; edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
    expect(check.detail).not.toContain("run flair doctor --fix");
  });

  test("an anchored threads: &t block is refused by --fix and fails with the manual remedy", () => {
    const before = "threads: &t\n  debug: true\n";
    const { dir, file } = fixture(before);
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: true } });
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("in a form flair doctor --fix does not edit; edit the file so threads.debug is false or absent, then restart Flair to apply it unless the launch configuration sets threads.debug to another value");
    expect(check.detail).not.toContain("run flair doctor --fix");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("not-located");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("keeps the key-and-colon spacing and every other byte of the line", () => {
    const before = "threads:\n  debug   :   true   # note\n  count: 2\n";
    const { dir, file } = fixture(before);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("threads:\n  debug   :   false   # note\n  count: 2\n");
  });

  test("a quoted debug: key is refused with the file's bytes unchanged", () => {
    const before = "threads:\n  \"debug\": true\n";
    const { dir, file } = fixture(before);
    expect(readThreadsDebug(dir)).toEqual({ kind: "ok", value: { kind: "boolean", value: true } });
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("not-located");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("a column-0 comment inside threads: above debug: true is rewritten, no duplicate key", () => {
    const before = "threads:\n# a comment at column 0\n  debug: true\n";
    const { dir, file } = fixture(before);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    const after = readFileSync(file, "utf-8");
    expect(after).toBe("threads:\n# a comment at column 0\n  debug: false\n");
    expect(after.match(/debug:/g)).toHaveLength(1);
  });

  test("a debug: nested under a child mapping of threads: is not touched", () => {
    const before = "threads:\n  count:\n    debug: true\n  debug: true\n";
    const { dir, file } = fixture(before);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("threads:\n  count:\n    debug: true\n  debug: false\n");
  });

  test("a missing debug: key is refused with the file's bytes unchanged, never appended", () => {
    const before = "threads:\n  count: null\n";
    const { dir, file } = fixture(before);
    // The gate refuses before the editor: the value is absent, not true.
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("CRLF config lines are accepted and CRLF endings are preserved (#3357)", () => {
    const before = "http:\r\n  port: 9926\r\nthreads:\r\n  debug: true\r\n";
    const { dir, file } = fixture(before);
    expect(threadsDebugCheck(dir).status).toBe("fail");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("http:\r\n  port: 9926\r\nthreads:\r\n  debug: false\r\n");
    expect(threadsDebugCheck(dir).status).toBe("ok");
  });

  test("a list value under threads.debug fails describing 'a list' (#3357)", () => {
    const before = "threads:\n  debug:\n    - 9229\n";
    const { dir, file } = fixture(before);
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("a list");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test.skipIf(process.platform === "win32")("atomic fix resolves symlinks and stages beside the resolved target (#3357)", () => {
    const linkDir = mkdtempSync(join(tmpdir(), "flair-3357-sym-link-"));
    const targetDir = mkdtempSync(join(tmpdir(), "flair-3357-sym-target-"));
    dirs.push(linkDir, targetDir);
    const target = join(targetDir, "real-config.yaml");
    const link = join(linkDir, "harper-config.yaml");
    writeFileSync(target, "threads:\n  debug: true\n", { mode: 0o600 });
    symlinkSync(target, link);

    let stagedPath: string | undefined;
    setThreadsDebugFsForTests({
      openSync: (path, flags, mode) => {
        stagedPath = String(path);
        return openSync(path, flags, mode);
      },
    });

    const fix = fixThreadsDebug(linkDir);
    expect(fix.changed).toBe(true);
    expect(stagedPath).toBeDefined();
    expect(dirname(stagedPath!)).toBe(dirname(realpathSync(target)));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf-8")).toBe("threads:\n  debug: false\n");
  });

  test("preserves every other line of a valid UTF-8 config with mixed LF and CRLF endings (#3357)", () => {
    const before = "http:\n  port: 9926\r\nthreads:\n  debug: true\r\n  count: 2\n";
    const { dir, file } = fixture(before);
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("http:\n  port: 9926\r\nthreads:\n  debug: false\r\n  count: 2\n");
  });

  test("atomic fix replaces the inode via rename and leaves no temp file (#3357)", () => {
    const before = "threads:\n  debug: true\n";
    const { dir, file } = fixture(before);
    const beforeIno = statSync(file).ino;
    let destInoBeforeRename: number | undefined;
    let destBytesBeforeRename: string | undefined;
    setThreadsDebugFsForTests({
      renameSync: (from, to) => {
        destInoBeforeRename = statSync(to).ino;
        destBytesBeforeRename = readFileSync(to, "utf-8");
        return renameSync(from, to);
      },
    });
    // Windows can reject replacement of an open destination. Hold the old descriptor only on POSIX.
    const fd = process.platform === "win32" ? undefined : openSync(file, "r");
    try {
      const fix = fixThreadsDebug(dir);
      expect(fix.changed).toBe(true);
      expect(destInoBeforeRename).toBe(beforeIno);
      expect(destBytesBeforeRename).toBe(before);
      expect(readFileSync(file, "utf-8")).toBe("threads:\n  debug: false\n");
      if (fd !== undefined) expect(readFileSync(fd, "utf-8")).toBe(before);
      expect(statSync(file).ino).not.toBe(beforeIno);
      const leftover = readdirSync(dir).filter((name) => name.startsWith(".harper-config.yaml.tmp-"));
      expect(leftover).toEqual([]);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });

  test("refuses with write-failed after an in-place edit during temp creation (#3357)", () => {
    const { dir, file } = fixture("threads:\n  debug: true\n");
    const newer = "threads:\n  debug: true\n  workers: 4\n";
    let replaced = false;
    setThreadsDebugFsForTests({
      openSync: (path, flags, mode) => {
        if (!replaced) {
          replaced = true;
          writeFileSync(file, newer, "utf-8");
          if (process.platform !== "win32") chmodSync(file, 0o640);
        }
        return openSync(path, flags, mode);
      },
    });
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("write-failed");
    expect(readFileSync(file, "utf-8")).toBe(newer);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o640);
    const leftover = readdirSync(dir).filter((name) => name.startsWith(".harper-config.yaml.tmp-"));
    expect(leftover).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("refuses when permissions change during the initial read (#3357)", () => {
    const { dir, file } = fixture("threads:\n  debug: true\n");
    chmodSync(file, 0o644);
    const duringRead = "threads:\n  debug: true\n# marker\n";
    let openCalls = 0;
    setThreadsDebugFsForTests({
      readConfigText: (fd) => {
        chmodSync(file, 0o600);
        writeFileSync(file, duringRead, "utf-8");
        return readFileSync(fd, "utf-8");
      },
      openSync: (path, flags, mode) => {
        openCalls += 1;
        return openSync(path, flags, mode);
      },
    });
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("write-failed");
    expect(readFileSync(file, "utf-8")).toBe(duringRead);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(openCalls).toBe(0);
  });

  test.skipIf(process.platform === "win32")("keeps 0600 staging permissions when the path is replaced during the read (#3357)", () => {
    const original = "threads:\n  debug: true\n# marker\n";
    const replacement = "threads:\n  debug: true\n";
    const { dir, file } = fixture(original);
    chmodSync(file, 0o600);
    const replacementFile = join(dir, "replacement.yaml");
    writeFileSync(replacementFile, replacement, "utf-8");
    chmodSync(replacementFile, 0o644);
    const stagedModes: number[] = [];
    setThreadsDebugFsForTests({
      readConfigText: (fd) => {
        renameSync(replacementFile, file);
        return readFileSync(fd, "utf-8");
      },
      fchmodSync: (fd, mode) => {
        stagedModes.push(Number(mode) & 0o777);
        fchmodSync(fd, mode);
      },
    });
    const fix = fixThreadsDebug(dir);
    expect(stagedModes).toEqual([0o600]);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("write-failed");
    expect(readFileSync(file, "utf-8")).toBe(replacement);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    const leftover = readdirSync(dir).filter((name) => name.startsWith(".harper-config.yaml.tmp-"));
    expect(leftover).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("atomic fix keeps 0644, 0600, and 0751 permission bits even under umask 077 (#3357)", () => {
    const prevUmask = process.umask(0o077);
    try {
      for (const expectedMode of [0o644, 0o600, 0o751] as const) {
        const { dir, file } = fixture("threads:\n  debug: true\n");
        chmodSync(file, expectedMode);
        const fix = fixThreadsDebug(dir);
        expect(fix.changed).toBe(true);
        expect(statSync(file).mode & 0o777).toBe(expectedMode);
      }
    } finally {
      process.umask(prevUmask);
    }
  });

  test.skipIf(typeof process.getuid !== "function")("runThreadsDebugFix refuses with warn and owner-labelled remedy when process.getuid does not match (#3357)", () => {
    const before = "threads:\n  debug: true\n";
    const { dir, file } = fixture(before);
    const fileUid = statSync(file).uid;
    const getuidSpy = spyOn(process, "getuid").mockReturnValue(fileUid + 1);
    try {
      const step = runThreadsDebugFix(dir);
      expect(step.changed).toBe(false);
      expect(step.error).toBe("write-failed");
      expect(step.print).toBe("warn");
      expect(step.message).toContain(`uid ${fileUid}`);
      expect(step.message).toContain("run flair doctor --fix as");
      expect(readFileSync(file, "utf-8")).toBe(before);
      const leftover = readdirSync(dir).filter((name) => name.startsWith(".harper-config.yaml.tmp-"));
      expect(leftover).toEqual([]);
    } finally {
      getuidSpy.mockRestore();
    }
  });

  test("opens temp file with 0600, calls fchownSync and fstatSync for original uid/gid, then fchmodSync (#3357)", () => {
    const before = "threads:\n  debug: true\n";
    const { dir, file } = fixture(before);
    const targetStat = statSync(file);
    const events: string[] = [];
    let stagedGid = targetStat.gid + 99;
    setThreadsDebugFsForTests({
      openSync: (path, flags, mode) => {
        events.push(`open:${Number(mode).toString(8)}`);
        return openSync(path, flags, mode);
      },
      fchownSync: (_fd, uid, gid) => {
        events.push(`fchown:${uid}:${gid}`);
        stagedGid = gid;
      },
      fstatSync: ((fd: number) => {
        const st = fstatSync(fd);
        events.push(`fstat:${st.uid}:${stagedGid}`);
        return { ...st, uid: targetStat.uid, gid: stagedGid };
      }) as unknown as typeof fstatSync,
      fchmodSync: (fd, mode) => {
        events.push(`fchmod:${(Number(mode) & 0o777).toString(8)}`);
        return fchmodSync(fd, mode);
      },
    });
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(true);
    expect(events[0]).toBe("open:600");
    expect(events[1]).toBe(`fchown:${targetStat.uid}:${targetStat.gid}`);
    expect(events[2]).toBe(`fstat:${targetStat.uid}:${targetStat.gid}`);
    expect(events[3]?.startsWith("fchmod:")).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("threads:\n  debug: false\n");
  });

  test.each([
    ["uid", 1, 0],
    ["gid", 0, 1],
  ] as const)("refuses to publish and cleans up temp file when original %s cannot be preserved (#3357)", (_field, uidOffset, gidOffset) => {
    const before = "threads:\n  debug: true\n";
    const { dir, file } = fixture(before);
    const targetStat = statSync(file);
    let chmodCalled = false;
    let renameCalled = false;
    setThreadsDebugFsForTests({
      fchownSync: () => {},
      fstatSync: ((fd: number) => {
        const st = fstatSync(fd);
        return { ...st, uid: targetStat.uid + uidOffset, gid: targetStat.gid + gidOffset };
      }) as unknown as typeof fstatSync,
      fchmodSync: () => {
        chmodCalled = true;
      },
      renameSync: (from, to) => {
        renameCalled = true;
        return renameSync(from, to);
      },
    });
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(fix.error).toBe("write-failed");
    expect(chmodCalled).toBe(false);
    expect(renameCalled).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
    const leftover = readdirSync(dir).filter((name) => name.startsWith(".harper-config.yaml.tmp-"));
    expect(leftover).toEqual([]);
  });
});

describe("runThreadsDebugFix", () => {
  test("prints ok when the file was rewritten", () => {
    const { dir } = fixture("threads:\n  debug: true\n");
    const step = runThreadsDebugFix(dir);
    expect(step.changed).toBe(true);
    expect(step.print).toBe("ok");
  });

  test("prints warn when the fix refused with a fixable error", () => {
    const { dir } = fixture("threads: { debug: true }\n");
    const step = runThreadsDebugFix(dir);
    expect(step.changed).toBe(false);
    expect(step.error).toBe("not-located");
    expect(step.print).toBe("warn");
  });

  test("prints none when the file is missing or unreadable", () => {
    const missing = fixture();
    const step = runThreadsDebugFix(missing.dir);
    expect(step.changed).toBe(false);
    expect(step.error).toBe("unreadable");
    expect(step.print).toBe("none");
  });

  test("prints none when threads.debug is already false", () => {
    const { dir } = fixture("threads:\n  debug: false\n");
    const step = runThreadsDebugFix(dir);
    expect(step.changed).toBe(false);
    expect(step.print).toBe("none");
  });
});

describe("other spellings Harper reads as threads_debug", () => {
  test("a top-level threads_debug: true fails while threads.debug is false, and --fix leaves the file unchanged", () => {
    const before = "threads:\n  count: 1\n  debug: false\nthreads_debug: true\n";
    const { dir, file } = fixture(before);
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("threads_debug");
    expect(check.detail).toContain("edit the file");
    expect(check.detail).not.toContain("--fix");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("a top-level threads_debug: true blocks the otherwise-editable threads.debug: true", () => {
    const before = "threads:\n  count: 1\n  debug: true\nthreads_debug: true\n";
    const { dir, file } = fixture(before);
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("threads_debug");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("an upper-case THREADS_DEBUG: true fails with no threads section", () => {
    const { dir, file } = fixture("THREADS_DEBUG: true\n");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("THREADS_DEBUG");
  });

  test("a case-varied Threads section with Debug: true fails naming Threads.Debug", () => {
    const { dir } = fixture("Threads:\n  Debug: true\n");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("Threads.Debug");
  });

  test("a case-varied Debug key inside the exact threads section fails naming threads.Debug", () => {
    const { dir } = fixture("threads:\n  Debug: true\n");
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("threads.Debug");
  });

  test("a threads_debug spelling set to false or null is ignored and the file passes", () => {
    const off = fixture("threads:\n  debug: false\nthreads_debug: false\n");
    expect(threadsDebugCheck(off.dir).status).toBe("ok");
    const empty = fixture("threads:\n  debug: false\nthreads_debug: null\n");
    expect(threadsDebugCheck(empty.dir).status).toBe("ok");
  });

  test("a threads_debug value that is neither boolean nor null fails with the file and a manual remedy, and --fix leaves the bytes unchanged", () => {
    const cases = ["threads_debug:\n  port: 9229\n", 'threads_debug: "true"\n', "threads_debug: 9229\n", "threads_debug: [true]\n"];
    for (const before of cases) {
      const { dir, file } = fixture(before);
      const check = threadsDebugCheck(dir);
      expect(check.status).toBe("fail");
      expect(check.detail).toContain(file);
      expect(check.detail).toContain("threads_debug");
      expect(check.detail).toContain("edit the file");
      expect(check.detail).not.toContain("--fix");
      const fix = fixThreadsDebug(dir);
      expect(fix.changed).toBe(false);
      expect(readFileSync(file, "utf-8")).toBe(before);
    }
  });

  test("a case-varied Threads section with debug: true fails naming Threads.debug and --fix leaves the bytes unchanged", () => {
    const before = "Threads:\n  debug: true\n";
    const { dir, file } = fixture(before);
    const check = threadsDebugCheck(dir);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(file);
    expect(check.detail).toContain("Threads.debug");
    const fix = fixThreadsDebug(dir);
    expect(fix.changed).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });
});
