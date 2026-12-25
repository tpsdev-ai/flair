// flair#3370 slice 1b — the one sidecar publication rule every CLI writer uses.
//
// Real publication against a real directory, with the filesystem seams wrapped
// so each step is observable and each failure can be injected. The record is
// bound to a birth read taken here and to a fresh hdb.pid read taken
// immediately before the rename.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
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
import { fileURLToPath } from "node:url";
import { publishDaemonSidecar, reportUnrecordedStart, type DaemonSidecarIo } from "../../src/lib/daemon-sidecar.ts";
import { gatherDaemonOwnerEvidence, readSidecar, resolveExpectedHttpOwnerPid } from "../../src/cli.ts";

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
    fstat: (fd) => { calls.push({ op: "fstat" }); return fstatSync(fd); },
    readInto: (fd, buffer, offset, length) => { calls.push({ op: "read" }); return readSync(fd, buffer, offset, length, null); },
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
      "fstat",
      "read",
      "read", // end of file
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
    test(`a ${variant} pidfile refuses publication at an O_NOFOLLOW, O_NONBLOCK read`, () => {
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
      expect((pidfileOpen?.flags ?? 0) & fsConstants.O_NONBLOCK).toBe(fsConstants.O_NONBLOCK);
      if (variant === "symlinked") {
        expect(lstatSync(join(dir, "hdb.pid")).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(dir, "pid-target.txt"), "utf-8")).toBe("4242\n");
      }
    });
  }
});

const PRIMITIVE_PATH = fileURLToPath(new URL("../../src/lib/daemon-sidecar.ts", import.meta.url));
/** A pid followed by padding: a valid pid once trimmed, but more than 32 bytes. */
const OVERSIZED_PIDFILE = `4242${" ".repeat(40)}\n`;

describe("flair#3370 — the pidfile read is bounded and does not wait for a FIFO writer", () => {
  test("a FIFO at hdb.pid refuses publication without blocking", () => {
    const dir = scratch();
    const prior = seedPriorSidecar(dir);
    expect(spawnSync("mkfifo", [join(dir, "hdb.pid")]).status).toBe(0);
    const script = join(scratch(), "publish-once.ts");
    writeFileSync(
      script,
      `import { publishDaemonSidecar } from ${JSON.stringify(PRIMITIVE_PATH)};\n` +
        `const outcome = publishDaemonSidecar(${JSON.stringify(dir)}, 4242, 19926, { flairVersion: "${VERSION}", readStartTime: () => ${BIRTH_MS} });\n` +
        "console.log(JSON.stringify(outcome));\n",
    );
    // An open that waits for a FIFO writer never returns; the deadline ends the child instead of the test run.
    const run = spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: 8_000 });
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    const outcome = JSON.parse(run.stdout.trim());
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect(outcome.reason).toContain("not a regular file");
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(tempFilesIn(dir)).toEqual([]);
  }, 15_000);

  test("a directory at hdb.pid refuses publication before any read", () => {
    const dir = scratch();
    mkdirSync(join(dir, "hdb.pid"));
    const prior = seedPriorSidecar(dir);
    const { outcome, calls } = publish(dir);
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect((outcome as { reason?: string }).reason).toContain("not a regular file");
    expect(calls.some((call) => call.op === "read")).toBe(false);
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(tempFilesIn(dir)).toEqual([]);
  });

  test("a pidfile larger than 32 bytes refuses publication before any read", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), OVERSIZED_PIDFILE);
    const prior = seedPriorSidecar(dir);
    const { outcome, calls } = publish(dir);
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect((outcome as { reason?: string }).reason).toContain("larger than 32 bytes");
    expect(calls.some((call) => call.op === "read")).toBe(false);
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(tempFilesIn(dir)).toEqual([]);
  });

  test("a pidfile read that returns more than 32 bytes after the size check refuses publication", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), OVERSIZED_PIDFILE);
    const prior = seedPriorSidecar(dir);
    // The file already holds more than 32 bytes; the injected fstat reports 5,
    // so the size check passes and the bound applied while reading refuses it.
    const { outcome, calls } = publish(dir, {
      fstat: (fd) => {
        const real = fstatSync(fd);
        return { isFile: () => real.isFile(), size: 5 };
      },
    });
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect((outcome as { reason?: string }).reason).toContain("larger than 32 bytes");
    expect(calls.some((call) => call.op === "read")).toBe(true);
    expect(calls.some((call) => call.op === "rename")).toBe(false);
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
    expect(tempFilesIn(dir)).toEqual([]);
  });

  test("a pidfile returned one byte per read still publishes", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    const { outcome, calls } = publish(dir, {
      readInto: (fd, buffer, offset) => readSync(fd, buffer, offset, 1, null),
    });
    expect(outcome).toEqual({ published: true, pid: 4242, startTimeMs: BIRTH_MS, port: 19926 });
    expect(readFileSync(sidecarPathIn(dir), "utf-8")).toContain('"pid": 4242');
  });
});

describe("flair#3370 — the pidfile names its pid in decimal", () => {
  for (const text of ["0x1092", "4.242e3", "+4242"]) {
    test(`a pidfile holding ${text} (4242 as a JavaScript number) refuses publication for pid 4242`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${text}\n`);
      const prior = seedPriorSidecar(dir);
      const { outcome } = publish(dir);
      expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
      expect((outcome as { reason?: string }).reason).toContain("does not contain a valid pid");
      expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
      expect(tempFilesIn(dir)).toEqual([]);
    });
  }
});

describe("flair#3370 — the pidfile pid is between 1 and 2147483647", () => {
  // The publisher is asked for the same number the file names, so only the
  // range check, not the pid comparison, can refuse it.
  for (const pid of [0, 2147483648]) {
    test(`a pidfile naming ${pid}, for pid ${pid}, refuses publication`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${pid}\n`);
      const prior = seedPriorSidecar(dir);
      const { outcome } = publish(dir, {}, pid);
      expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
      expect((outcome as { reason?: string }).reason).toContain("does not contain a valid pid");
      expect(readFileSync(sidecarPathIn(dir), "utf-8")).toBe(prior);
      expect(tempFilesIn(dir)).toEqual([]);
    });
  }
  for (const pid of [1, 2147483647]) {
    test(`a pidfile naming ${pid}, for pid ${pid}, publishes`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${pid}\n`);
      const { outcome } = publish(dir, {}, pid);
      expect(outcome).toMatchObject({ published: true, pid });
    });
  }
});

describe("flair#3370 — the 32-byte pidfile bound is exact", () => {
  const AT_LIMIT = `4242${" ".repeat(27)}\n`;
  const OVER_LIMIT = `4242${" ".repeat(28)}\n`;
  test("the bound fixtures are 32 and 33 bytes", () => {
    expect(Buffer.byteLength(AT_LIMIT)).toBe(32);
    expect(Buffer.byteLength(OVER_LIMIT)).toBe(33);
  });
  test("a 32-byte pidfile publishes, and a 33-byte one refuses at the size check", () => {
    const at = scratch();
    writeFileSync(join(at, "hdb.pid"), AT_LIMIT);
    expect(publish(at).outcome).toMatchObject({ published: true, pid: 4242 });
    const over = scratch();
    writeFileSync(join(over, "hdb.pid"), OVER_LIMIT);
    const prior = seedPriorSidecar(over);
    const { outcome, calls } = publish(over);
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect((outcome as { reason?: string }).reason).toContain("larger than 32 bytes");
    expect(calls.some((call) => call.op === "read")).toBe(false);
    expect(readFileSync(sidecarPathIn(over), "utf-8")).toBe(prior);
  });
  test("past a size check that saw 5 bytes, a 32-byte read publishes and a 33-byte read refuses", () => {
    const smallStat = {
      fstat: (fd: number) => {
        const real = fstatSync(fd);
        return { isFile: () => real.isFile(), size: 5 };
      },
    };
    const at = scratch();
    writeFileSync(join(at, "hdb.pid"), AT_LIMIT);
    expect(publish(at, smallStat).outcome).toMatchObject({ published: true, pid: 4242 });
    const over = scratch();
    writeFileSync(join(over, "hdb.pid"), OVER_LIMIT);
    const prior = seedPriorSidecar(over);
    const { outcome, calls } = publish(over, smallStat);
    expect(outcome).toMatchObject({ published: false, stage: "pidfile" });
    expect((outcome as { reason?: string }).reason).toContain("larger than 32 bytes");
    expect(calls.some((call) => call.op === "read")).toBe(true);
    expect(readFileSync(sidecarPathIn(over), "utf-8")).toBe(prior);
    expect(tempFilesIn(over)).toEqual([]);
  });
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

describe("flair#3585 — the user's own data directory in the flair home loses its group write bit", () => {
  const savedHome = process.env.HOME;
  let home: string;
  let dataDir: string;
  let warn: ReturnType<typeof spyOn>;

  /** A data directory with hdb.pid and the given mode. */
  function instance(dir: string, mode: number): string {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "hdb.pid"), "4242\n", { mode: 0o600 });
    chmodSync(dir, mode);
    return dir;
  }
  const modeOf = (dir: string): number => statSync(dir).mode & 0o7777;
  const printed = (): string[] => warn.mock.calls.map((call: unknown[]) => String(call[0]));
  /** A refusal that names the directory, the cause and the command, changes no mode and writes no record. */
  function expectRefused(outcome: ReturnType<typeof publishDaemonSidecar>, dir: string, mode: number, command: string, lead = "Run"): string {
    expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
    const reason = (outcome as { reason: string }).reason;
    expect(reason).toContain(`data directory ${dir} is ${mode & 0o002 ? "world" : "group"}-writable`);
    expect(reason).toContain(`there. ${lead} ${command} ${dir}; the server needs no restart`);
    expect(modeOf(dir)).toBe(mode);
    expect(readdirSync(dir)).toEqual(["hdb.pid"]);
    expect(printed()).toEqual([]);
    return reason;
  }

  beforeEach(() => {
    home = scratch();
    process.env.HOME = home;
    dataDir = join(home, ".flair", "data");
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  test("the record is written, only the group's write bit goes, and one line names both modes", () => {
    instance(dataDir, 0o1775);
    expect(publish(dataDir).outcome).toMatchObject({ published: true, pid: 4242 });
    expect(modeOf(dataDir)).toBe(0o1755);
    expect(printed()).toEqual([`Data directory ${dataDir} was group-writable; permissions tightened from 1775 to 1755.`]);
    expect(publish(dataDir).outcome.published).toBe(true);
    expect(printed()).toHaveLength(1);
  });

  test("a directory outside the flair home is refused, and the printed command helps", () => {
    const outside = instance(join(home, "elsewhere", "data"), 0o775);
    expectRefused(publish(outside).outcome, outside, 0o775, "chmod g-w");
    expect(spawnSync("chmod", ["g-w", outside], { timeout: 10_000 }).status).toBe(0);
    expect(publish(outside).outcome.published).toBe(true);
  });

  test("a sibling of the flair home whose name starts the same is outside it", () => {
    mkdirSync(join(home, ".flair"));
    const sibling = instance(join(home, ".flair-old", "data"), 0o775);
    expectRefused(publish(sibling).outcome, sibling, 0o775, "chmod g-w");
  });

  test("a flair home that is a link is not Flair's to change", () => {
    const real = instance(join(home, "disk", "data"), 0o775);
    symlinkSync(join(home, "disk"), join(home, ".flair"));
    expectRefused(publish(dataDir).outcome, real, 0o775, "chmod g-w");
  });

  const OWNER_FIRST = "Make the user that runs the server its owner (chown), then run";

  test("another user's directory is refused, and the server's user has to own it first, for root too", () => {
    instance(dataDir, 0o775);
    const getuid = spyOn(process, "getuid").mockReturnValue(4242);
    try {
      expectRefused(publish(dataDir).outcome, dataDir, 0o775, "chmod g-w", OWNER_FIRST);
      getuid.mockReturnValue(0);
      const stat = (path: string) => Object.assign(statSync(path), { uid: 0 });
      expectRefused(publish(dataDir, { stat }).outcome, dataDir, 0o775, "chmod g-w", OWNER_FIRST);
    } finally {
      getuid.mockRestore();
    }
  });

  for (const mode of [0o777, 0o757]) {
    test(`mode ${mode.toString(8)} is refused by the writer and the reader`, () => {
      instance(dataDir, mode);
      const reason = expectRefused(publish(dataDir).outcome, dataDir, mode, "chmod go-w");
      expect(gatherDaemonOwnerEvidence(dataDir).dataDirUnsafe).toBe(reason);
    });
  }

  test("a data directory that is a link is refused, and its target keeps its mode", () => {
    const target = instance(join(home, ".flair", "real"), 0o775);
    symlinkSync(target, dataDir);
    const outcome = publish(dataDir).outcome;
    expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
    expect((outcome as { reason: string }).reason).toBe(`data directory ${dataDir} is a symbolic link; see "A symlinked data directory is refused at boot" in docs/upgrade.md`);
    expect(readFileSync(join(import.meta.dir, "../../docs/upgrade.md"), "utf-8")).toContain("\n### A symlinked data directory is refused at boot\n");
    expect(gatherDaemonOwnerEvidence(dataDir).dataDirUnsafe).toBe((outcome as { reason: string }).reason);
    expect(modeOf(target)).toBe(0o775);
  });

  for (const [label, replace] of [
    ["another directory", (path: string) => { instance(path, 0o775); }],
    ["a link", (path: string) => symlinkSync(`${path}.checked`, path)],
  ] as const) {
    test(`${label} put in its place between the check and the change is not changed`, () => {
      instance(dataDir, 0o775);
      let opened = 0;
      const outcome = publish(dataDir, {
        open: (path, flags, mode) => {
          if (path === dataDir) {
            opened = flags;
            renameSync(dataDir, `${dataDir}.checked`);
            replace(dataDir);
          }
          return openSync(path, flags, mode);
        },
      }).outcome;
      const reason = expectRefused(outcome, dataDir, 0o775, "chmod g-w");
      expect(reason).toContain("Flair could not change it");
      expect(modeOf(`${dataDir}.checked`)).toBe(0o775);
      // Without O_DIRECTORY the open would wait for a writer when a named pipe took the place.
      expect(opened & fsConstants.O_DIRECTORY).toBe(fsConstants.O_DIRECTORY);
    });
  }

  test("the same inode number on another device is another directory", () => {
    instance(dataDir, 0o775);
    const stat = (path: string) => Object.assign(statSync(path), { dev: statSync(path).dev + 1 });
    expect(expectRefused(publish(dataDir, { stat }).outcome, dataDir, 0o775, "chmod g-w")).toContain("another directory took its place");
  });

  test("a failed change is refused with its reason, and nothing is thrown", () => {
    instance(dataDir, 0o775);
    const fchmod = () => { throw Object.assign(new Error("injected"), { code: "EPERM" }); };
    const { outcome, calls } = publish(dataDir, { fchmod });
    expect(expectRefused(outcome, dataDir, 0o775, "chmod g-w")).toContain("(Flair could not change it: EPERM)");
    expect(calls.filter((call) => call.op === "close")).toHaveLength(1);
  });

  test("a change that had no effect is refused", () => {
    instance(dataDir, 0o775);
    expectRefused(publish(dataDir, { fchmod: () => {} }).outcome, dataDir, 0o775, "chmod g-w");
  });

  /** Publish while `change` happens between the check of the directory and the open of it. */
  function publishDuring(change: () => void) {
    return publish(dataDir, {
      open: (path, flags, mode) => {
        if (path === dataDir) change();
        return openSync(path, flags, mode);
      },
    }).outcome;
  }

  test("a directory that everyone can write to by the time it is open is left as it is", () => {
    instance(dataDir, 0o775);
    expectRefused(publishDuring(() => chmodSync(dataDir, 0o777)), dataDir, 0o777, "chmod go-w");
  });

  test("a directory that is tightened by the time it is open gets the record, and no line", () => {
    instance(dataDir, 0o775);
    expect(publishDuring(() => chmodSync(dataDir, 0o755)).published).toBe(true);
    expect(modeOf(dataDir)).toBe(0o755);
    expect(printed()).toEqual([]);
  });

  test("a directory that is another user's by the time it is open is left as it is", () => {
    instance(dataDir, 0o775);
    let getuid: ReturnType<typeof spyOn> | undefined;
    try {
      const outcome = publishDuring(() => { getuid = spyOn(process, "getuid").mockReturnValue(4242); });
      expectRefused(outcome, dataDir, 0o775, "chmod g-w", OWNER_FIRST);
    } finally {
      getuid?.mockRestore();
    }
  });

  test("a control character in the directory is printed as an escape, and the command still names the directory", () => {
    const outside = instance(join(home, "a\x1b[31m\u202eb"), 0o775);
    const refused = publish(outside).outcome as { reason: string };
    expect(refused.reason).toStartWith(`data directory ${home}/a\\u{1b}[31m\\u{202e}b is group-writable`);
    expect(refused.reason).toContain(`chmod g-w $'${home}/a\\x1b[31m\\xe2\\x80\\xaeb'; the server`);
    symlinkSync(outside, join(home, "l\x1b\u202ek"));
    const linked = publish(join(home, "l\x1b\u202ek")).outcome as { reason: string };
    expect(linked.reason).toStartWith(`data directory ${home}/l\\u{1b}\\u{202e}k is a symbolic link`);
    expect(publish(instance(join(home, ".flair", "d\x1b\u202ed"), 0o775)).outcome.published).toBe(true);
    expect(printed()[0]).toStartWith(`Data directory ${home}/.flair/d\\u{1b}\\u{202e}d was group-writable`);
    const gone = publish(join(home, "g\x1b\u202en")).outcome as { reason: string };
    expect(gone.reason).toBe(`data directory ${home}/g\\u{1b}\\u{202e}n could not be inspected (ENOENT)`);
    expect([refused.reason, linked.reason, gone.reason, printed()[0]].join("")).not.toMatch(/[\x1b\u202e]/);
    // The reader prints the same two sentences without the writer.
    expect(resolveExpectedHttpOwnerPid(outside, 1)).toEqual({ kind: "unverified", reason: refused.reason });
    expect(resolveExpectedHttpOwnerPid(join(home, "l\x1b\u202ek"), 1)).toEqual({ kind: "unverified", reason: linked.reason });
  });

  test("the owner row of `flair doctor` names the directory when no record names the process, and changes nothing", () => {
    instance(dataDir, 0o775);
    const line = `data directory ${dataDir} is group-writable, so Flair keeps no process record there. Run chmod g-w ${dataDir}; the server needs no restart`;
    expect(resolveExpectedHttpOwnerPid(dataDir, 1)).toEqual({ kind: "unverified", reason: line });
    seedPriorSidecar(dataDir);
    const other = resolveExpectedHttpOwnerPid(dataDir, 1) as { reason: string };
    expect(other.reason).toContain("the sidecar records pid 1111");
    expect(other.reason).toEndWith(`; ${line}`);
    expect(modeOf(dataDir)).toBe(0o775);
    chmodSync(dataDir, 0o755);
    expect((resolveExpectedHttpOwnerPid(dataDir, 1) as { reason: string }).reason).not.toContain("writable");
  });

  test("a start reports a refused record and says nothing about a written one", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      reportUnrecordedStart({ published: true, pid: 1, startTimeMs: 1, port: 1 });
      expect(error).not.toHaveBeenCalled();
      reportUnrecordedStart({ published: false, stage: "data-dir", reason: "the reason" });
      expect(error.mock.calls).toEqual([["⚠️  Flair could not write its process record of this server, so stop and restart can refuse it: the reason"]]);
    } finally {
      error.mockRestore();
    }
  });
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
    { step: "pidfile fstat", code: "EFSTATINJ", overrides: () => ({ fstat: () => { throw Object.assign(new Error("injected fstat"), { code: "EFSTATINJ" }); } }) },
    { step: "pidfile read", code: "EREADINJ", overrides: () => ({ readInto: () => { throw Object.assign(new Error("injected read"), { code: "EREADINJ" }); } }) },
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

  for (const suffix of ["/.", "/./", "/sub/.."]) {
    test(`a symlinked data directory named as link${suffix} is refused`, () => {
      const dir = scratch();
      const real = join(dir, "real");
      mkdirSync(join(real, "sub"), { recursive: true, mode: 0o700 });
      writeFileSync(join(real, "hdb.pid"), "4242\n");
      symlinkSync(real, join(dir, "link"));
      const { outcome } = publish(`${join(dir, "link")}${suffix}`);
      expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
      expect(readdirSync(real).sort()).toEqual(["hdb.pid", "sub"]);
    });
  }

  for (const suffix of ["/.", "/sub/.."]) {
    test(`a data directory named as data${suffix} is inspected and published as data`, () => {
      const dir = scratch();
      const data = join(dir, "data");
      mkdirSync(join(data, "sub"), { recursive: true, mode: 0o700 });
      writeFileSync(join(data, "hdb.pid"), "4242\n");
      const { outcome, calls } = publish(`${data}${suffix}`);
      expect(outcome.published).toBe(true);
      expect(calls.filter((call) => call.op === "lstat").map((call) => call.path)).toEqual([data]);
      expect(calls.filter((call) => call.op === "realpath").map((call) => call.path)).toEqual([data]);
      const destinations = calls
        .filter((call) => (call.op === "open" || call.op === "rename") && call.path !== undefined)
        .map((call) => dirname(call.path!));
      expect(destinations.length).toBeGreaterThan(0);
      for (const directory of destinations) expect(directory).toBe(data);
      expect(readFileSync(sidecarPathIn(data), "utf-8")).toContain('"pid": 4242');
    });
  }

  test("an empty data directory path is refused and nothing is opened", () => {
    const { outcome, calls } = publish("");
    expect(outcome).toMatchObject({ published: false, stage: "data-dir" });
    expect(calls).toEqual([]);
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
