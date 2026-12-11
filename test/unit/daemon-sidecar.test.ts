// flair#3370 slice 1b — the one sidecar publication rule every CLI writer uses.
//
// Real publication against a real directory, with the filesystem seams wrapped
// so each step is observable and each failure can be injected. The record is
// bound to a birth read taken here and to a fresh hdb.pid read taken
// immediately before the rename.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishDaemonSidecar, type DaemonSidecarIo } from "../../src/lib/daemon-sidecar.ts";
import { gatherDaemonOwnerEvidence, readSidecar } from "../../src/cli.ts";

const dirs: string[] = [];
function scratch(): string {
  // Canonical: publication opens through realpath, and macOS tmpdir() is a /var alias of /private/var.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "flair-sidecar-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VERSION = "9.9.9";
const BIRTH_MS = 1_700_000_000_000;
const TEMP_TAG = "attempt-a";
const tempPathIn = (dir: string): string => join(dir, `.flair-daemon.json.${TEMP_TAG}.tmp`);
const sidecarPathIn = (dir: string): string => join(dir, "flair-daemon.json");
const tempFilesIn = (dir: string): string[] => readdirSync(dir).filter((name) => name.endsWith(".tmp"));

function birth(ms: number | null = BIRTH_MS): () => number | null {
  return () => ms;
}

type Call = { op: string; path?: string; flags?: number; mode?: number };

/** Real filesystem seams, every call recorded; individual steps injectable. */
function recordingIo(overrides: Partial<DaemonSidecarIo> = {}, beforeRename?: (from: string, to: string) => void) {
  const calls: Call[] = [];
  const io: Partial<DaemonSidecarIo> = {
    realpath: (path) => { calls.push({ op: "realpath", path }); return realpathSync(path); },
    lstat: (path) => { calls.push({ op: "lstat", path }); return lstatSync(path); },
    stat: (path) => { calls.push({ op: "stat", path }); return statSync(path); },
    open: (path, flags, mode) => {
      calls.push({ op: "open", path, flags, mode });
      return openSync(path, flags, mode);
    },
    write: (fd, data) => { calls.push({ op: "write" }); return writeSync(fd, data); },
    fchmod: (fd, mode) => { calls.push({ op: "fchmod", mode }); fchmodSync(fd, mode); },
    fsync: (fd) => { calls.push({ op: "fsync" }); fsyncSync(fd); },
    close: (fd) => { calls.push({ op: "close" }); closeSync(fd); },
    read: (fd) => { calls.push({ op: "read" }); return readFileSync(fd, "utf-8"); },
    rename: (from, to) => { beforeRename?.(from, to); calls.push({ op: "rename", path: to }); renameSync(from, to); },
    unlink: (path) => { calls.push({ op: "unlink", path }); unlinkSync(path); },
    tempTag: () => TEMP_TAG,
    ...overrides,
  };
  return { io, calls };
}

function seedPriorSidecar(dir: string): string {
  const prior = `${JSON.stringify({ pid: 1111, startTimeMs: 1, port: 1, flairVersion: "0.0.1" }, null, 2)}\n`;
  writeFileSync(sidecarPathIn(dir), prior);
  return prior;
}

function publish(
  dir: string,
  overrides: Partial<DaemonSidecarIo> = {},
  pid = 4242,
  beforeRename?: (from: string, to: string) => void,
) {
  const { io, calls } = recordingIo(overrides, beforeRename);
  const outcome = publishDaemonSidecar(dir, pid, 19926, {
    flairVersion: VERSION,
    readStartTime: birth(),
    io,
  });
  return { outcome, calls };
}

describe("flair#3370 — publication bytes and mode", () => {
  test("publishes the exact record bytes with mode 0600", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const { outcome } = publish(dir);
    expect(outcome).toEqual({ published: true, pid: 4242, startTimeMs: BIRTH_MS, port: 19926 });
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(
      JSON.stringify({ pid: 4242, startTimeMs: BIRTH_MS, port: 19926, flairVersion: VERSION }, null, 2) + "\n",
    );
    expect(statSync(sidecarPathIn(dir)).mode & 0o777).toBe(0o600);
  });

  test("the write is flushed and the pidfile is re-read before the commit rename", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const prior = seedPriorSidecar(dir);
    let priorStillInPlace = false;
    const { outcome, calls } = publish(dir, {}, 4242, (_from, to) => {
      // The prior record is still the record until the rename commits.
      priorStillInPlace = readFileSync(to, "utf-8") === prior;
    });
    expect(outcome.published).toBe(true);
    expect(priorStillInPlace).toBe(true);
    const sequence = calls.map((call) => {
      if (call.op !== "open" || call.flags === undefined) return call.op;
      return call.flags & fsConstants.O_WRONLY ? "open-temp" : "open-pidfile";
    });
    expect(sequence).toEqual([
      "lstat",
      "realpath",
      "stat",
      "open-temp",
      "write",
      "fchmod",
      "fsync",
      "close",
      "open-pidfile",
      "read",
      "close",
      "rename",
    ]);
  });
});

describe("flair#3370 — the fresh pidfile read is the arbiter", () => {
  test("a pidfile changed after the temp write cancels the rename and keeps the prior record", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const prior = seedPriorSidecar(dir);
    const { outcome, calls } = publish(dir, {
      write: (fd, data) => {
        const written = writeSync(fd, data);
        writeFileSync(join(dir, "hdb.pid"), "5252\n");
        return written;
      },
    });
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(calls.some((call) => call.op === "rename")).toBe(false);
    expect(tempFilesIn(dir)).toEqual([]);
  });

  for (const variant of ["missing", "non-numeric", "symlinked"] as const) {
    test(`a ${variant} pidfile refuses publication at an O_NOFOLLOW read`, () => {
      const dir = scratch();
      if (variant === "non-numeric") writeFileSync(join(dir, "hdb.pid"), "not-a-pid\n");
      if (variant === "symlinked") {
        const target = join(dir, "pid-target.txt");
        writeFileSync(target, "4242\n");
        symlinkSync(target, join(dir, "hdb.pid"));
      }
      const prior = seedPriorSidecar(dir);
      const { outcome, calls } = publish(dir);
      expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
      expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
      expect(tempFilesIn(dir)).toEqual([]);
      const pidfileOpen = calls.find(
        (call) => call.op === "open" && call.path === join(dir, "hdb.pid"),
      );
      expect((pidfileOpen?.flags ?? 0) & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
      if (variant === "symlinked") {
        expect(lstatSync(join(dir, "hdb.pid")).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(dir, "pid-target.txt"), "utf-8")).toBe("4242\n");
      }
    });
  }
});

describe("flair#3370 — a shared-write directory cannot receive publication", () => {
  for (const [label, mode] of [["group-writable", 0o770], ["world-writable", 0o707]] as const) {
    test(`${label} directory refuses publication and keeps the prior record`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), "4242\n", { mode: 0o600 });
      const prior = seedPriorSidecar(dir);
      chmodSync(dir, mode);
      chmodSync(sidecarPathIn(dir), 0o600);
      try {
        const { outcome, calls } = publish(dir);
        expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
        expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
        expect(calls.some((call) => call.op === "rename")).toBe(false);
        // The read side is unchanged: this record is still readable.
        expect(readSidecar(dir)).toMatchObject({ kind: "present", pid: 1111 });
        const owner = gatherDaemonOwnerEvidence(dir);
        expect(owner.sidecar).toMatchObject({ kind: "present", pid: 1111 });
        if (mode === 0o770) expect(owner.dataDirUnsafe).toBeNull();
        else expect(owner.dataDirUnsafe).toContain("world-writable");
      } finally {
        chmodSync(dir, 0o700);
      }
    });
  }
});

describe("flair#3370 — the temp inode is exclusive, never followed, never adopted", () => {
  test("a symlink planted at the temp candidate is preserved along with the prior record", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const prior = seedPriorSidecar(dir);
    const target = join(dir, "planted-target.txt");
    writeFileSync(target, "sentinel\n");
    symlinkSync(target, tempPathIn(dir));
    const { outcome, calls } = publish(dir);
    expect(outcome).toMatchObject({ published: false, stage: "temp-open" });
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(readFileSync(target, "utf-8")).toBe("sentinel\n");
    expect(lstatSync(tempPathIn(dir)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(tempPathIn(dir))).toBe(target);
    // The candidate this attempt did not create is never unlinked.
    expect(calls.some((call) => call.op === "unlink")).toBe(false);
    const tempOpen = calls.find((call) => call.op === "open");
    for (const bit of [
      fsConstants.O_WRONLY,
      fsConstants.O_CREAT,
      fsConstants.O_EXCL,
      fsConstants.O_NOFOLLOW,
    ]) {
      expect((tempOpen?.flags ?? 0) & bit).toBe(bit);
    }
    expect(tempOpen?.mode).toBe(0o600);
  });
});

describe("flair#3370 — failures are reported, never thrown", () => {
  const failures: Array<{ step: string; code: string; overrides: (dir: string) => Partial<DaemonSidecarIo> }> = [
    { step: "temp-open", code: "EOPENINJ", overrides: () => ({ open: () => { throw Object.assign(new Error("injected open"), { code: "EOPENINJ" }); } }) },
    { step: "write", code: "EWRITEINJ", overrides: () => ({ write: () => { throw Object.assign(new Error("injected write"), { code: "EWRITEINJ" }); } }) },
    { step: "fchmod", code: "EFCHMODINJ", overrides: () => ({ fchmod: () => { throw Object.assign(new Error("injected fchmod"), { code: "EFCHMODINJ" }); } }) },
    { step: "fsync", code: "EFSYNCINJ", overrides: () => ({ fsync: () => { throw Object.assign(new Error("injected fsync"), { code: "EFSYNCINJ" }); } }) },
    { step: "rename", code: "ERENAMEINJ", overrides: () => ({ rename: () => { throw Object.assign(new Error("injected rename"), { code: "ERENAMEINJ" }); } }) },
  ];

  const SIBLING_TEMP = ".flair-daemon.json.other.tmp";

  for (const failure of failures) {
    test(`an injected ${failure.step} failure keeps the prior record and leaves only the other attempt's temp`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), "4242\n");
      const prior = seedPriorSidecar(dir);
      writeFileSync(join(dir, SIBLING_TEMP), "sibling\n");
      const { outcome } = publish(dir, failure.overrides(dir));
      expect(outcome.published).toBe(false);
      expect((outcome as { reason?: string }).reason).toContain(failure.code);
      expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
      expect(tempFilesIn(dir)).toEqual([SIBLING_TEMP]);
    });
  }
});

describe("flair#3370 — one canonical directory", () => {
  test("a data directory given as a symlink with a trailing slash is refused", () => {
    const dir = scratch();
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, "hdb.pid"), "4242\n");
    symlinkSync(real, join(dir, "link"));
    const { outcome } = publish(`${join(dir, "link")}/`);
    expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
    expect(readdirSync(real)).toEqual(["hdb.pid"]);
  });

  test("a symlinked parent publishes through the canonical directory after resolution", () => {
    const base = scratch();
    const realBase = join(base, "real");
    const dataDir = join(realBase, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "hdb.pid"), "4242\n");
    symlinkSync(realBase, join(base, "alias"));
    const aliased = join(base, "alias", "data");
    const canonical = realpathSync(dataDir);
    const { outcome, calls } = publish(aliased);
    expect(outcome.published).toBe(true);
    expect(readFileSync(join(canonical, "flair-daemon.json"), "utf-8")).toContain('"pid": 4242');
    const destinations = calls
      .filter((call) => (call.op === "open" || call.op === "rename") && call.path !== undefined)
      .map((call) => dirname(call.path!));
    expect(destinations.length).toBeGreaterThan(0);
    for (const directory of destinations) expect(directory).toBe(canonical);
    expect(readdirSync(canonical)).toContain("flair-daemon.json");
  });

  test("a symlinked data directory itself is refused without resolving it", () => {
    const dir = scratch();
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, "hdb.pid"), "4242\n");
    symlinkSync(real, join(dir, "link"));
    const { outcome, calls } = publish(join(dir, "link"));
    expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
    expect(calls.some((call) => call.op === "realpath")).toBe(false);
    expect(readdirSync(real)).toEqual(["hdb.pid"]);
  });

  test("an unknown birth writes nothing and leaves no temp", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const prior = seedPriorSidecar(dir);
    const { io, calls } = recordingIo();
    const outcome = publishDaemonSidecar(dir, 4242, 19926, {
      flairVersion: VERSION,
      readStartTime: birth(null),
      io,
    });
    expect(outcome).toMatchObject({ published: false, stage: "birth" });
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(tempFilesIn(dir)).toEqual([]);
    expect(calls.some((call) => call.op === "open")).toBe(false);
  });
});
