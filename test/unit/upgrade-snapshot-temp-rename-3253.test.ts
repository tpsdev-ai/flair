// Unit tests for flair#3253: createDataSnapshot packs into a temporary file
// in the snapshot directory and renames it to the final snapshot name only
// after packing succeeds. A failure must leave no snapshot-named partial
// archive behind, so a later prune cannot keep the partial in place of a good
// snapshot. On a failure after this call has created the temporary file,
// including a failed close, createDataSnapshot unlinks the temporary path; a
// failed removal is reported with its path. A file already at the temporary
// path (EEXIST) is left untouched. A snapshot
// directory that is a symbolic link or not a directory, or, where
// process.getuid exists, is owned by another user or writable by group or
// others, is refused before anything is written to it.
//
// Real filesystem only — throwaway temp dirs, no Harper, no sockets.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createDataSnapshot, pruneOldSnapshots } from "../../src/cli";
import { setDataSnapshotFsForTests } from "../../src/commands/upgrade";
import { buildRecoveryLines } from "../../src/engine-version";
import { validateSnapshotArchive } from "../../src/lib/safe-snapshot-extract.js";

const CLI = join(import.meta.dirname, "..", "..", "src", "cli.ts");

const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const isRoot = uid === 0;

// A directory another uid owns and this uid cannot write: "/" when another uid
// owns it with no group or other write bit (never as root, which owns "/", or
// where process.getuid is missing).
const rootDirStat = statSync("/");
const rootDirOwner = rootDirStat.uid;
const foreignOwnedDir =
  uid !== undefined && !isRoot && rootDirOwner !== uid && (rootDirStat.mode & 0o022) === 0 ? "/" : null;
if (foreignOwnedDir === null) {
  console.log("skipping the foreign-owner case: no directory owned by another uid is available to this uid");
}
if (uid === undefined) {
  console.log("skipping the 0777 and 0770 cases: process.getuid is missing");
  console.log("skipping the mode-at-creation case: process.getuid is missing");
}

// The names `snapshot list` and pruneOldSnapshots read.
function snapshotNames(root: string): string[] {
  return readdirSync(root).filter((f) => f.startsWith("flair-data-") && f.endsWith(".tar.gz"));
}

function partialNames(root: string): string[] {
  return readdirSync(root).filter((f) => f.startsWith(".partial-"));
}

function seedSnapshot(root: string, name: string, mtimeOffsetSeconds: number): void {
  const p = join(root, name);
  writeFileSync(p, "earlier snapshot");
  const t = new Date(Date.now() + mtimeOffsetSeconds * 1000);
  utimesSync(p, t, t);
}

describe("createDataSnapshot — temp file + rename (#3253)", () => {
  let root: string;
  let dataDir: string;
  let snapshotRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "flair3253-"));
    dataDir = join(root, "data");
    snapshotRoot = join(root, "snapshots");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(snapshotRoot, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    setDataSnapshotFsForTests(null);
    rmSync(root, { recursive: true, force: true });
  });

  // (a) A pack that fails midway. chmod 000 makes the file unreadable to a
  // non-root uid; root ignores the mode, so the case is skipped there (the
  // brief for #3253 specifies this skip).
  test.skipIf(isRoot)(
    "a failed pack leaves no snapshot-named archive and no temporary file, and pruning keeps every earlier snapshot",
    async () => {
      const earlier = [
        ["flair-data-earliest.tar.gz", -300],
        ["flair-data-middle.tar.gz", -200],
        ["flair-data-latest.tar.gz", -100],
      ] as const;
      for (const [name, offset] of earlier) seedSnapshot(snapshotRoot, name, offset);

      writeFileSync(join(dataDir, "readable.txt"), "ok");
      const unreadable = join(dataDir, "unreadable.bin");
      writeFileSync(unreadable, "secret");
      chmodSync(unreadable, 0o000);

      await expect(createDataSnapshot(dataDir, snapshotRoot)).rejects.toThrow();

      expect(snapshotNames(snapshotRoot).sort()).toEqual(earlier.map(([name]) => name).sort());
      expect(partialNames(snapshotRoot)).toEqual([]);

      const removed = pruneOldSnapshots(3, snapshotRoot);
      expect(removed).toEqual([]);
      expect(snapshotNames(snapshotRoot).sort()).toEqual(earlier.map(([name]) => name).sort());
    },
  );

  // (b) A successful pack publishes exactly one 0600 archive that the
  // restore-side validator accepts, and leaves no temp file.
  test("a successful pack publishes one mode-0600 archive the validator accepts and leaves no temp file", async () => {
    writeFileSync(join(dataDir, "agent.key"), "key-material", { mode: 0o600 });
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);

    const names = snapshotNames(snapshotRoot);
    expect(names.length).toBe(1);
    expect(join(snapshotRoot, names[0])).toBe(snapshotPath);
    expect(statSync(snapshotPath).mode & 0o777).toBe(0o600);
    expect(partialNames(snapshotRoot)).toEqual([]);

    await validateSnapshotArchive({ file: snapshotPath, targetDir: dataDir });
  });

  // (c) The size is read from the temporary file before the rename, so a
  // failed read leaves nothing under a snapshot name.
  test("a failed size read rejects with no snapshot-named archive and no temporary file", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const sizeFailure = new Error("injected size-read failure");
    setDataSnapshotFsForTests({ statSize: () => { throw sizeFailure; } });

    const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

    expect(err).toBe(sizeFailure);
    expect(readdirSync(snapshotRoot)).toEqual([]);
  });

  // (d) A failed pack whose temporary-file removal also fails. Same chmod 000
  // pack failure and root skip as (a).
  test.skipIf(isRoot)(
    "a failed pack whose temporary-file removal fails rejects naming both failures and the temporary file",
    async () => {
      const unreadable = join(dataDir, "unreadable.bin");
      writeFileSync(unreadable, "secret");
      chmodSync(unreadable, 0o000);
      const removalFailure = new Error("injected removal failure");
      const removed: string[] = [];
      setDataSnapshotFsForTests({ unlink: (path) => { removed.push(path); throw removalFailure; } });

      const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

      expect(removed.length).toBe(1);
      const tempPath = removed[0];
      expect(err).toBeInstanceOf(AggregateError);
      const { errors, message } = err as AggregateError;
      expect(errors.length).toBe(2);
      expect((errors[0] as NodeJS.ErrnoException).code).toBe("EACCES");
      expect(errors[1]).toBe(removalFailure);
      expect(message).toContain((errors[0] as Error).message);
      expect(message).toContain(removalFailure.message);
      expect(message).toContain(tempPath);
      // The injected removal left the temporary file; no snapshot-named archive.
      expect(readdirSync(snapshotRoot)).toEqual([basename(tempPath)]);
    },
  );

  // (e) openSync refuses a temporary-file name that already exists; the file
  // there was not created by this call, so it is not removed.
  test("an existing file at the temporary-file name is refused and left untouched", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const name = ".partial-0123456789abcdef";
    const existing = join(snapshotRoot, name);
    writeFileSync(existing, "another writer's file");
    setDataSnapshotFsForTests({ tempName: () => name });

    const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

    expect((err as NodeJS.ErrnoException).code).toBe("EEXIST");
    expect(readFileSync(existing, "utf8")).toBe("another writer's file");
    expect(readdirSync(snapshotRoot)).toEqual([name]);
  });

  // (f) The real readers, `flair snapshot list --json` (spawned with HOME and
  // USERPROFILE set to the fixture directory), pruneOldSnapshots and
  // buildRecoveryLines, skip a leftover temporary file next to three good
  // snapshots.
  test("a leftover temporary file is not listed, counted, pruned or offered for restore", () => {
    const dir = join(root, ".flair", "upgrade-snapshots");
    mkdirSync(dir, { recursive: true });
    const good = [
      ["flair-data-2026-01-01T00-00-00-000Z.tar.gz", -300],
      ["flair-data-2026-01-02T00-00-00-000Z.tar.gz", -200],
      ["flair-data-2026-01-03T00-00-00-000Z.tar.gz", -100],
    ] as const;
    for (const [name, offset] of good) seedSnapshot(dir, name, offset);
    const goodNames = good.map(([name]) => name);
    // Newest by mtime, so list and prune would rank it first if they admitted it.
    const leftover = ".partial-0123456789abcdef";
    seedSnapshot(dir, leftover, 0);

    const list = spawnSync(process.execPath, [CLI, "snapshot", "list", "--json"], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, HOME: root, USERPROFILE: root },
    });
    expect(list.status, `${list.stderr}`).toBe(0);
    const rows = JSON.parse(list.stdout) as Array<{ file: string; path: string }>;
    // The child read the fixture directory.
    expect(rows.map((r) => r.path).sort()).toEqual(goodNames.map((name) => join(dir, name)).sort());
    expect(rows.map((r) => r.file).sort()).toEqual([...goodNames].sort());

    expect(pruneOldSnapshots(3, dir)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual([...goodNames, leftover].sort());

    const lines = buildRecoveryLines(dir).join("\n");
    expect(lines).toContain(`flair snapshot restore ${join(dir, goodNames[2])}`);
    expect(lines).not.toContain(leftover);

    // With the good snapshots gone, the leftover is not offered on its own.
    for (const name of goodNames) rmSync(join(dir, name));
    const aloneLines = buildRecoveryLines(dir).join("\n");
    expect(aloneLines).toContain("No pre-upgrade snapshot was found.");
    expect(aloneLines).not.toContain(leftover);
  }, 30_000);

  // (g) A close that fails after openSync created the temporary file. The
  // injected close really closes the descriptor, then throws.
  test("a failed close rejects with the close error and removes the temporary file", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const closeFailure = new Error("injected close failure");
    const entriesAtClose: string[][] = [];
    setDataSnapshotFsForTests({
      close: (fd) => {
        entriesAtClose.push(readdirSync(snapshotRoot));
        closeSync(fd);
        throw closeFailure;
      },
    });

    const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

    expect(err).toBe(closeFailure);
    expect(entriesAtClose.length).toBe(1);
    expect(entriesAtClose[0].length).toBe(1);
    expect(entriesAtClose[0][0]).toStartWith(".partial-");
    expect(readdirSync(snapshotRoot)).toEqual([]);
  });

  // (h) Unsafe snapshot directories, on the real filesystem. Each is refused
  // with an error naming the path, its owner and mode, and the fix. The owner
  // and write-bit refusals apply where process.getuid exists; their cases are
  // skipped with a printed reason elsewhere.
  const refusal = (dir: string, owner: number, mode: string, rest: string) =>
    `refusing snapshot directory "${dir}" (owner uid ${owner}, mode ${mode}): ${rest}`;

  test.skipIf(uid === undefined)("a snapshot directory writable by others (0777) is refused with nothing written, and chmod 700 clears it", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    chmodSync(snapshotRoot, 0o777);

    const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      refusal(snapshotRoot, uid as number, "777", `it is writable by group or others; run chmod 700 "${snapshotRoot}"`),
    );
    expect(readdirSync(snapshotRoot)).toEqual([]);

    chmodSync(snapshotRoot, 0o700);
    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
    expect(readdirSync(snapshotRoot)).toEqual([basename(snapshotPath)]);
  });

  test.skipIf(uid === undefined)("a group-writable snapshot directory (0770) is refused with nothing written", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    chmodSync(snapshotRoot, 0o770);

    const err = await createDataSnapshot(dataDir, snapshotRoot).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      refusal(snapshotRoot, uid as number, "770", `it is writable by group or others; run chmod 700 "${snapshotRoot}"`),
    );
    expect(readdirSync(snapshotRoot)).toEqual([]);
  });

  test("a symbolic link to an owner-only directory is refused with nothing written through it", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const target = join(root, "link-target");
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, "snapshots-link");
    symlinkSync(target, link);

    const err = await createDataSnapshot(dataDir, link).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toStartWith(`refusing snapshot directory "${link}" (owner uid ${lstatSync(link).uid}, mode `);
    expect(message).toEndWith(`: it is a symbolic link; remove the link and run mkdir -m 700 "${link}"`);
    expect(readdirSync(target)).toEqual([]);
  });

  test("a regular file at the snapshot directory path is refused and left unchanged", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const notADir = join(root, "snapshots-file");
    writeFileSync(notADir, "not a directory", { mode: 0o600 });

    const err = await createDataSnapshot(dataDir, notADir).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      refusal(notADir, lstatSync(notADir).uid, (lstatSync(notADir).mode & 0o777).toString(8).padStart(3, "0"), "it is not a directory; move it aside so the next snapshot can create the directory"),
    );
    expect(readFileSync(notADir, "utf8")).toBe("not a directory");
  });

  // A trailing "/" or "/." makes lstat follow a symbolic link; the path is
  // normalized before it is checked.
  async function expectLinkRefusedWithSuffix(suffix: string): Promise<void> {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const target = join(root, "link-target");
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, "snapshots-link");
    symlinkSync(target, link);

    const err = await createDataSnapshot(dataDir, `${link}${suffix}`).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toStartWith(`refusing snapshot directory "${link}" (owner uid ${lstatSync(link).uid}, mode `);
    expect(message).toEndWith(`: it is a symbolic link; remove the link and run mkdir -m 700 "${link}"`);
    expect(readdirSync(target)).toEqual([]);
  }

  test("a symbolic link named with a trailing slash is refused with nothing written through it", async () => {
    await expectLinkRefusedWithSuffix("/");
  });

  test("a symbolic link named with a trailing slash and dot is refused with nothing written through it", async () => {
    await expectLinkRefusedWithSuffix("/.");
  });

  // lstat resolves "<link>/.." on disk (the link target's parent), while the
  // archive path is joined lexically (the link's own directory); the
  // normalized path is the one checked.
  test.skipIf(uid === undefined)("a symbolic link followed by .. inside a 0777 directory is refused as writable with nothing written", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const writable = join(root, "writable");
    mkdirSync(writable);
    chmodSync(writable, 0o777);
    const safe = join(root, "safe");
    mkdirSync(safe, { mode: 0o700 });
    const sub = join(safe, "sub");
    mkdirSync(sub, { mode: 0o700 });
    const link = join(writable, "link-to-sub");
    symlinkSync(sub, link);

    const err = await createDataSnapshot(dataDir, `${link}/..`).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      refusal(writable, uid as number, "777", `it is writable by group or others; run chmod 700 "${writable}"`),
    );
    expect(readdirSync(writable)).toEqual(["link-to-sub"]);
    expect(readdirSync(safe)).toEqual(["sub"]);
  });

  test("a regular file named with a trailing slash is refused as not a directory and left unchanged", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const notADir = join(root, "snapshots-file");
    writeFileSync(notADir, "not a directory", { mode: 0o600 });

    const err = await createDataSnapshot(dataDir, `${notADir}/`).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      refusal(notADir, lstatSync(notADir).uid, (lstatSync(notADir).mode & 0o777).toString(8).padStart(3, "0"), "it is not a directory; move it aside so the next snapshot can create the directory"),
    );
    expect(readFileSync(notADir, "utf8")).toBe("not a directory");
  });

  test.skipIf(foreignOwnedDir === null)("a snapshot directory owned by another user is refused", async () => {
    const dir = foreignOwnedDir as string;

    const err = await createDataSnapshot(dataDir, dir).then(() => undefined, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toStartWith(`refusing snapshot directory "${dir}" (owner uid ${rootDirOwner}, mode `);
    expect(message).toEndWith(`: it is not owned by the current user (uid ${uid}); move it aside so the next snapshot can create one you own`);
  });

  // (i) An empty path is refused rather than resolved to the current directory.
  // The test runs from an owner-only directory, so without the refusal a
  // snapshot would land there.
  test("an empty snapshot directory path is refused with nothing written to the current directory", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const cwdDir = join(root, "cwd");
    mkdirSync(cwdDir, { mode: 0o700 });
    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    let err: unknown;
    try {
      err = await createDataSnapshot(dataDir, "").then(() => undefined, (e: unknown) => e);
    } finally {
      process.chdir(originalCwd);
    }

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("refusing an empty snapshot directory path; pass the directory to write the snapshot to");
    expect(readdirSync(cwdDir)).toEqual([]);
  });

  // (j) The mode at creation, read from the real temporary descriptor in the
  // close hook, which runs before tar writes to the file.
  test.skipIf(uid === undefined)("the temporary file is mode 0600 and empty when it is created", async () => {
    writeFileSync(join(dataDir, "harper-config.yaml"), "some: config\n");
    const atCreation: Array<{ mode: number; size: number }> = [];
    setDataSnapshotFsForTests({
      close: (fd) => {
        const st = fstatSync(fd);
        atCreation.push({ mode: st.mode & 0o777, size: st.size });
        closeSync(fd);
      },
    });

    const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);

    expect(atCreation).toEqual([{ mode: 0o600, size: 0 }]);
    expect(readdirSync(snapshotRoot)).toEqual([basename(snapshotPath)]);
  });
});
