// Unit tests for flair#3253: createDataSnapshot packs into a temporary file
// in the snapshot directory and renames it to the final snapshot name only
// after packing succeeds. A failure must leave neither a snapshot-named
// partial archive nor a temporary file behind, so a later prune cannot keep
// the partial in place of a good snapshot.
//
// Real filesystem only — throwaway temp dirs, no Harper, no sockets.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDataSnapshot, pruneOldSnapshots } from "../../src/cli";
import { validateSnapshotArchive } from "../../src/lib/safe-snapshot-extract.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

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
    mkdirSync(snapshotRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // (a) A pack that fails midway. chmod 000 makes the file unreadable to a
  // non-root uid; root ignores the mode, so the case is skipped there with
  // the reason printed (the brief for #3253 specifies this skip).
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
});
