/**
 * downgrade-procedure-doc.test.ts — runs the documented downgrade block
 * (docs/upgrade.md, "### Procedure") exactly as published.
 *
 * The block is read out of the doc after the `<!-- downgrade-procedure -->`
 * marker and only its three assignment lines are replaced. `flair` and `npm`
 * resolve to stub executables that append their argv to a log and exit with
 * the code the case sets; `lsof` is stubbed the same way (also printing any
 * listing or stderr text the case sets) except in the not-installed and
 * real-lsof cases; `bash`, `tar`, `mktemp`, `mv`, `date` and `find` are the
 * real tools.
 * The snapshot is made by the REAL `createDataSnapshot()` (the same function
 * `flair upgrade` uses: Node tar, cwd = the data dir, entries "./...",
 * preservePaths: true), so the test exercises the archive the product
 * actually writes through the system `tar` command the doc names.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createDataSnapshot } from "../../src/cli";
import { tempDir } from "../helpers/temp-dir";

const REPO_ROOT = realpathSync(join(import.meta.dir, "..", ".."));
const DOC_PATH = join(REPO_ROOT, "docs", "upgrade.md");
const MARKER = "<!-- downgrade-procedure -->";
const PREVIOUS = "9.9.9";
const PORT = "43871";

function findBash(): string {
  for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
    try {
      return realpathSync(candidate);
    } catch {
      // try the next path
    }
  }
  throw new Error("bash not found in /bin/bash or /usr/bin/bash");
}
const BASH: string = findBash();

type Entry =
  | { path: string; type: "dir" }
  | { path: string; type: "file"; mode: number; sha: string }
  | { path: string; type: "symlink"; target: string; mode: number };

/** Stable, byte-level description of a directory tree (symlinks not followed). */
function manifest(root: string): Entry[] {
  const out: Entry[] = [];
  const walk = (rel: string): void => {
    const abs = rel ? join(root, rel) : root;
    const children = readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const childRel = rel ? join(rel, child.name) : child.name;
      const childAbs = join(root, childRel);
      if (child.isSymbolicLink()) {
        const target = readlinkSync(childAbs);
        const st = lstatSync(childAbs);
        out.push({ path: childRel, type: "symlink", target, mode: st.mode & 0o777 });
      } else if (child.isDirectory()) {
        out.push({ path: childRel, type: "dir" });
        walk(childRel);
      } else if (child.isFile()) {
        const bytes = readFileSync(childAbs);
        const st = lstatSync(childAbs);
        out.push({
          path: childRel,
          type: "file",
          mode: st.mode & 0o777,
          sha: createHash("sha256").update(bytes).digest("hex"),
        });
      }
    }
  };
  walk("");
  return out;
}

function newerDirs(home: string): string[] {
  return readdirSync(join(home, ".flair")).filter((name) => name.startsWith("data.newer-"));
}

function logLines(logPath: string): string[] {
  let text: string;
  try {
    text = readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  return text.trim().split("\n").filter(Boolean);
}

/** The fenced bash block that follows the marker line in docs/upgrade.md. */
function documentedBlock(): string {
  const doc = readFileSync(DOC_PATH, "utf8");
  const at = doc.indexOf(MARKER);
  expect(at).toBeGreaterThanOrEqual(0);
  const after = doc.slice(at + MARKER.length);
  const open = after.indexOf("```bash");
  expect(open).toBeGreaterThanOrEqual(0);
  const start = open + "```bash".length;
  const close = after.indexOf("```", start);
  expect(close).toBeGreaterThan(start);
  return after.slice(start, close).replace(/^\n/, "").replace(/\n$/, "");
}

function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Replace ONLY the block's three assignment lines with this case's values. */
function prepareScript(block: string, snapshotPath: string): string {
  const seen = { SNAPSHOT: 0, PREVIOUS: 0, PORT: 0 };
  const lines = block.split("\n").map((line) => {
    if (line.startsWith("SNAPSHOT=")) {
      seen.SNAPSHOT += 1;
      return `SNAPSHOT=${singleQuote(snapshotPath)}`;
    }
    if (line.startsWith("PREVIOUS=")) {
      seen.PREVIOUS += 1;
      return `PREVIOUS=${PREVIOUS}`;
    }
    if (line.startsWith("PORT=")) {
      seen.PORT += 1;
      return `PORT=${PORT}`;
    }
    return line;
  });
  expect(seen).toEqual({ SNAPSHOT: 1, PREVIOUS: 1, PORT: 1 });
  return lines.join("\n");
}

const FLAIR_STUB = `#!/bin/sh
printf 'flair %s\\n' "$*" >> "$STUB_LOG"
if [ "$1" = "start" ]; then
  if [ ! -f "$HOME/.flair/data/nested/regular.txt" ]; then exit 42; fi
  found=0
  for d in "$HOME"/.flair/data.newer-*; do
    if [ -d "$d" ]; then found=1; fi
  done
  if [ "$found" != "1" ]; then exit 43; fi
fi
exit "$FLAIR_EXIT"
`;

const NPM_STUB = `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$STUB_LOG"
exit "$NPM_EXIT"
`;

const LSOF_STUB = `#!/bin/sh
printf 'lsof %s\\n' "$*" >> "$STUB_LOG"
if [ -n "$LSOF_STDOUT" ]; then printf '%s\\n' "$LSOF_STDOUT"; fi
if [ -n "$LSOF_STDERR" ]; then printf '%s\\n' "$LSOF_STDERR" >&2; fi
exit "$LSOF_EXIT"
`;

function installStub(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** Resolve a real tool before PATH is narrowed to the stubs + tools dir. */
function realTool(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const real = realpathSync(candidate);
      if (!lstatSync(real).isDirectory()) return real;
    } catch {
      // not in this directory
    }
  }
  throw new Error(`real ${name} not found on PATH`);
}

function tryRealTool(name: string): string | null {
  try {
    return realTool(name);
  } catch {
    return null;
  }
}

/** Real lsof, or null when the host has none (case (h) is skipped then). */
const REAL_LSOF = tryRealTool("lsof");
if (!REAL_LSOF) {
  console.warn("SKIPPED (h): lsof is not installed on this host");
}

interface Fixture {
  home: string;
  dataDir: string;
  snapshotPath: string;
  logPath: string;
  stubDir: string;
  toolsDir: string;
  snapshotManifest: Entry[];
  newerManifest: Entry[];
}

interface ExitCodes {
  flair?: number;
  npm?: number;
  lsof?: number;
}

/** What the stub lsof prints before it exits; both default to nothing. */
interface LsofOutput {
  stdout?: string;
  stderr?: string;
}

type LsofMode = "stub" | "none" | "real";

async function setup(lsofMode: LsofMode = "stub"): Promise<Fixture> {
  const home = tempDir("flair-downgrade-doc-");
  const dataDir = join(home, ".flair", "data");
  const snapshotRoot = join(home, ".flair", "upgrade-snapshots");
  mkdirSync(join(dataDir, "nested"), { recursive: true });
  writeFileSync(join(dataDir, "nested", "regular.txt"), "regular content\n");
  writeFileSync(join(dataDir, "secret.txt"), "secret material\n");
  chmodSync(join(dataDir, "secret.txt"), 0o600);
  symlinkSync("nested/regular.txt", join(dataDir, "rel-link"));
  symlinkSync(join(dataDir, "nested", "regular.txt"), join(dataDir, "abs-link"));

  const { path: snapshotPath } = await createDataSnapshot(dataDir, snapshotRoot);
  const snapshotManifest = manifest(dataDir);

  // Move the live tree on to a "newer" state after the snapshot, so a restore
  // that silently leaves the live directory in place is visible.
  rmSync(join(dataDir, "nested"), { recursive: true, force: true });
  writeFileSync(join(dataDir, "newer-state.txt"), "newer state\n");
  const newerManifest = manifest(dataDir);

  const stubDir = join(home, ".stubs");
  const toolsDir = join(home, ".tools");
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(toolsDir, { recursive: true });
  installStub(stubDir, "flair", FLAIR_STUB);
  installStub(stubDir, "npm", NPM_STUB);
  if (lsofMode === "stub") installStub(stubDir, "lsof", LSOF_STUB);
  for (const name of ["tar", "mktemp", "mv", "date", "gzip", "find"]) {
    const real = realTool(name);
    symlinkSync(real, join(toolsDir, name));
  }
  if (lsofMode === "real") {
    if (!REAL_LSOF) throw new Error("real lsof not found on PATH");
    symlinkSync(REAL_LSOF, join(toolsDir, "lsof"));
  }

  return {
    home,
    dataDir,
    snapshotPath,
    logPath: join(home, "calls.log"),
    stubDir,
    toolsDir,
    snapshotManifest,
    newerManifest,
  };
}

/**
 * Move the live data dir to `real-data` in the temp HOME and leave
 * ~/.flair/data as a symlink to it; returns the target's path.
 */
function symlinkDataDir(fixture: Fixture): string {
  const target = join(fixture.home, "real-data");
  renameSync(fixture.dataDir, target);
  symlinkSync(target, fixture.dataDir);
  return target;
}

function runBlock(fixture: Fixture, codes: ExitCodes = {}, lsofOutput: LsofOutput = {}) {
  const scriptPath = join(fixture.home, "block.sh");
  writeFileSync(scriptPath, prepareScript(documentedBlock(), fixture.snapshotPath));
  const env = {
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    TMPDIR: fixture.home,
    PATH: `${fixture.stubDir}:${fixture.toolsDir}`,
    STUB_LOG: fixture.logPath,
    FLAIR_EXIT: String(codes.flair ?? 0),
    NPM_EXIT: String(codes.npm ?? 0),
    LSOF_EXIT: String(codes.lsof ?? 1),
    LSOF_STDOUT: lsofOutput.stdout ?? "",
    LSOF_STDERR: lsofOutput.stderr ?? "",
  };
  return spawnSync(BASH, [scriptPath], { encoding: "utf-8", env, timeout: 20_000 });
}

describe("docs/upgrade.md downgrade procedure", () => {
  test("(a) success: restores the snapshot, keeps the newer dir, runs in order", async () => {
    const fixture = await setup();
    const result = runBlock(fixture);

    expect(result.status).toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.snapshotManifest);
    // Root layout: the archive's "./..." entries land at the data dir root,
    // never under a nested data/ directory.
    const restoredPaths = manifest(fixture.dataDir).map((entry) => entry.path);
    expect(restoredPaths).not.toContain("data");
    expect(restoredPaths.some((path) => path.startsWith("data/"))).toBe(false);

    const secret = lstatSync(join(fixture.dataDir, "secret.txt"));
    expect(secret.mode & 0o777).toBe(0o600);
    const relTarget = readlinkSync(join(fixture.dataDir, "rel-link"));
    expect(relTarget).toBe("nested/regular.txt");
    expect(lstatSync(join(fixture.dataDir, "rel-link")).isSymbolicLink()).toBe(true);
    const absTarget = readlinkSync(join(fixture.dataDir, "abs-link"));
    expect(absTarget).toBe(join(fixture.home, ".flair", "data", "nested", "regular.txt"));
    expect(lstatSync(join(fixture.dataDir, "abs-link")).isSymbolicLink()).toBe(true);

    const kept = newerDirs(fixture.home);
    expect(kept).toHaveLength(1);
    expect(manifest(join(fixture.home, ".flair", kept[0]))).toEqual(fixture.newerManifest);

    // The `flair start` stub only exits 0 when the restored tree is in place
    // and a data.newer-* directory already exists, so this order is also proof
    // that start ran after both renames.
    expect(logLines(fixture.logPath)).toEqual([
      "flair stop",
      `lsof -w +D ${join(fixture.home, ".flair", "data")}`,
      `npm install -g @tpsdev-ai/flair@${PREVIOUS}`,
      `flair start --port ${PORT}`,
      "flair status",
      "flair doctor",
    ]);
  }, 30_000);

  test("(b) flair stop fails: the live data dir is untouched", async () => {
    const fixture = await setup();
    const result = runBlock(fixture, { flair: 1 });

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
  }, 30_000);

  test("(c) corrupt snapshot: the live data dir is untouched", async () => {
    const fixture = await setup();
    const archive = readFileSync(fixture.snapshotPath);
    // Cut inside the gzip stream. bsdtar 3.5.3 (macOS) rejects this archive at
    // open and extracts nothing; a tar that extracts the entries before the cut
    // could write partial state into a direct extraction into the live
    // directory. Either way the live directory must stay untouched, and the
    // block's readability check stops it before any extraction.
    writeFileSync(fixture.snapshotPath, archive.subarray(0, Math.floor(archive.length * 0.8)));

    const result = runBlock(fixture);
    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
  }, 30_000);

  test("(d) npm install fails: the live data dir is untouched", async () => {
    const fixture = await setup();
    const result = runBlock(fixture, { npm: 1 });

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
  }, 30_000);

  test("(e) lsof reports the data dir open: the live data dir is untouched", async () => {
    const fixture = await setup();
    const result = runBlock(fixture, { lsof: 0 });

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
  }, 30_000);

  test("(f) lsof exits with an error: the live data dir is untouched", async () => {
    const fixture = await setup();
    const result = runBlock(fixture, { lsof: 2 });

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
    expect(result.stderr).toContain("exit 2");
  }, 30_000);

  test("(g) lsof is not installed: the live data dir is untouched", async () => {
    const fixture = await setup("none");

    // The block's PATH holds only the stub and tool directories; confirm no
    // lsof exists in either of them.
    for (const dir of [fixture.stubDir, fixture.toolsDir]) {
      expect(readdirSync(dir)).not.toContain("lsof");
    }

    const result = runBlock(fixture);

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
    expect(result.stderr).toContain("exit 127");
  }, 30_000);

  test.skipIf(!REAL_LSOF)(
    "(h) real lsof: a child holding a file open makes the block refuse; with the child gone the block proceeds",
    async () => {
      if (!REAL_LSOF) throw new Error("real lsof not found on PATH");
      const fixture = await setup("real");

      const fd = openSync(join(fixture.dataDir, "secret.txt"), "r");
      const holder = spawn("sleep", ["30"], { stdio: [fd, "ignore", "ignore"], timeout: 20_000 });
      closeSync(fd);
      try {
        // Bounded wait: the child must be visible to lsof before the block runs.
        const deadline = Date.now() + 10_000;
        for (;;) {
          const probe = spawnSync(REAL_LSOF, ["+D", fixture.dataDir], { encoding: "utf-8", timeout: 5_000 });
          if (probe.status === 0) break;
          if (probe.status === 1) {
            if (probe.stdout.includes(fixture.dataDir)) break;
          } else {
            throw new Error(`lsof probe failed with exit ${probe.status}: ${probe.stderr}`);
          }
          if (Date.now() >= deadline) throw new Error("the child never appeared as an open file under the data dir");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        const blocked = runBlock(fixture);
        expect(blocked.status).not.toBe(0);
        expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
        const blockedLog = logLines(fixture.logPath);
        expect(blockedLog.filter((line) => line.startsWith("npm "))).toEqual([]);
        expect(blockedLog.filter((line) => line.startsWith("flair start"))).toEqual([]);
        expect(newerDirs(fixture.home)).toEqual([]);
      } finally {
        holder.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (holder.exitCode !== null) resolve();
          else holder.once("exit", () => resolve());
        });
      }

      // The child is gone: lsof's listing is empty, so the block reaches npm.
      writeFileSync(fixture.logPath, "");
      const allowed = runBlock(fixture);
      expect(allowed.status).toBe(0);
      expect(manifest(fixture.dataDir)).toEqual(fixture.snapshotManifest);
      const allowedLog = logLines(fixture.logPath);
      expect(allowedLog.some((line) => line.startsWith("npm "))).toBe(true);
    },
    30_000,
  );

  test("(i) lsof exits 1 with output on stderr: the live data dir is untouched", async () => {
    const fixture = await setup();
    // Under -w a clean probe leaves stderr empty. For a path it cannot stat,
    // lsof -w exits 1 with an empty listing and prints only its usage text on
    // stderr (lsof 4.91 shown); any stderr text on exit 1 must refuse.
    const result = runBlock(
      fixture,
      { lsof: 1 },
      { stderr: "lsof 4.91\n usage: [-?abhlnNoOPRtUvVX] [+|-c c] [+|-d s] [+D D] [+|-f[cgG]]" },
    );

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
    expect(result.stderr).toContain("the lsof probe of ~/.flair/data failed");
    expect(result.stderr).toContain(join(fixture.home, "flair-lsof-err-"));
  }, 30_000);

  test("(j) the data dir is missing: the block refuses before lsof runs", async () => {
    const fixture = await setup();
    rmSync(fixture.dataDir, { recursive: true, force: true });
    const result = runBlock(fixture);

    expect(result.status).not.toBe(0);
    // Nothing was created in its place: no data, staging or data.newer-* dir.
    expect(readdirSync(join(fixture.home, ".flair"))).toEqual(["upgrade-snapshots"]);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("lsof "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(result.stderr).toContain("~/.flair/data is missing, not a directory, or not readable and searchable");
  }, 30_000);

  // Root reads and searches a mode-000 directory, so the case means nothing there.
  test.skipIf(process.getuid?.() === 0)(
    "(j2) the data dir is not readable: the block refuses before lsof runs",
    async () => {
      const fixture = await setup();
      const mode = lstatSync(fixture.dataDir).mode & 0o777;
      chmodSync(fixture.dataDir, 0o000);
      let result: ReturnType<typeof runBlock>;
      try {
        result = runBlock(fixture);
      } finally {
        // Restore the mode wherever the directory ended up, so the tree can be
        // read and removed even when a broken block moved it aside.
        for (const name of readdirSync(join(fixture.home, ".flair"))) {
          if (name === "data" || name.startsWith("data.newer-")) {
            chmodSync(join(fixture.home, ".flair", name), mode);
          }
        }
      }

      expect(result.status).not.toBe(0);
      expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
      const log = logLines(fixture.logPath);
      expect(log.filter((line) => line.startsWith("lsof "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
      expect(newerDirs(fixture.home)).toEqual([]);
      expect(result.stderr).toContain("~/.flair/data is missing, not a directory, or not readable and searchable");
    },
    30_000,
  );

  test("(j3) the data path is a file, not a directory: the block refuses before lsof runs", async () => {
    const fixture = await setup();
    rmSync(fixture.dataDir, { recursive: true, force: true });
    writeFileSync(fixture.dataDir, "not a directory\n");
    const result = runBlock(fixture);

    expect(result.status).not.toBe(0);
    expect(lstatSync(fixture.dataDir).isFile()).toBe(true);
    expect(readFileSync(fixture.dataDir, "utf8")).toBe("not a directory\n");
    // Nothing was created beside it: no staging or data.newer-* dir.
    expect(readdirSync(join(fixture.home, ".flair")).sort()).toEqual(["data", "upgrade-snapshots"]);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("lsof "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(result.stderr).toContain("~/.flair/data is missing, not a directory, or not readable and searchable");
  }, 30_000);

  test("(k) lsof exits 1 with a listing that names a file under the data dir: the live data dir is untouched", async () => {
    const fixture = await setup();
    // Real lsof +D can exit 1 and still list an open file below the directory.
    const listing = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      `sleep    4242 user    0r   REG   1,18       16 4242 ${join(fixture.dataDir, "secret.txt")}`,
    ].join("\n");
    const result = runBlock(fixture, { lsof: 1 }, { stdout: listing });

    expect(result.status).not.toBe(0);
    expect(manifest(fixture.dataDir)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
    expect(result.stderr).toContain("a process still has ~/.flair/data open");
  }, 30_000);

  // Root reads and searches a mode-000 directory, so the case means nothing there.
  test.skipIf(process.getuid?.() === 0)(
    "(l) a directory under the data dir is not readable: the block refuses before lsof runs",
    async () => {
      const fixture = await setup();
      const locked = join(fixture.dataDir, "locked");
      mkdirSync(locked);
      const before = manifest(fixture.dataDir);
      const mode = lstatSync(locked).mode & 0o777;
      chmodSync(locked, 0o000);
      let result: ReturnType<typeof runBlock>;
      try {
        result = runBlock(fixture);
      } finally {
        // Restore the mode wherever the directory ended up, so the tree can be
        // read and removed even when a broken block moved it aside.
        for (const name of readdirSync(join(fixture.home, ".flair"))) {
          if (name === "data" || name.startsWith("data.newer-")) {
            try {
              chmodSync(join(fixture.home, ".flair", name, "locked"), mode);
            } catch {
              // not in this directory
            }
          }
        }
      }

      expect(result.status).not.toBe(0);
      expect(manifest(fixture.dataDir)).toEqual(before);
      const log = logLines(fixture.logPath);
      expect(log.filter((line) => line.startsWith("lsof "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
      expect(newerDirs(fixture.home)).toEqual([]);
      expect(result.stderr).toContain("a directory under ~/.flair/data cannot be read");
      // find names the directory it could not read.
      expect(result.stderr).toContain(locked);
    },
    30_000,
  );

  test("(m) ~/.flair/data is a symlink and lsof lists a file under its target: the target is untouched", async () => {
    const fixture = await setup();
    const target = symlinkDataDir(fixture);
    // For a symlinked directory, lsof on macOS printed the target's path, so
    // the listing does not contain ~/.flair/data at all.
    const held = join(target, "secret.txt");
    expect(held).not.toContain(join(".flair", "data"));
    const listing = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      `sleep    4242 user    0r   REG   1,18       16 4242 ${held}`,
    ].join("\n");
    const result = runBlock(fixture, { lsof: 1 }, { stdout: listing });

    expect(result.status).not.toBe(0);
    expect(lstatSync(fixture.dataDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(fixture.dataDir)).toBe(target);
    expect(manifest(target)).toEqual(fixture.newerManifest);
    const log = logLines(fixture.logPath);
    expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
    expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
    expect(newerDirs(fixture.home)).toEqual([]);
    expect(result.stderr).toContain("a process still has ~/.flair/data open");
  }, 30_000);

  // Root reads and searches a mode-000 directory, so the case means nothing there.
  test.skipIf(process.getuid?.() === 0)(
    "(m2) ~/.flair/data is a symlink whose target holds an unreadable directory: the block refuses before lsof runs",
    async () => {
      const fixture = await setup();
      const target = symlinkDataDir(fixture);
      const locked = join(target, "locked");
      mkdirSync(locked);
      const before = manifest(target);
      const mode = lstatSync(locked).mode & 0o777;
      chmodSync(locked, 0o000);
      let result: ReturnType<typeof runBlock>;
      try {
        result = runBlock(fixture);
      } finally {
        // The block only ever moves the link, so the target stays where it is.
        chmodSync(locked, mode);
      }

      expect(result.status).not.toBe(0);
      expect(lstatSync(fixture.dataDir).isSymbolicLink()).toBe(true);
      expect(manifest(target)).toEqual(before);
      const log = logLines(fixture.logPath);
      expect(log.filter((line) => line.startsWith("lsof "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("npm "))).toEqual([]);
      expect(log.filter((line) => line.startsWith("flair start"))).toEqual([]);
      expect(newerDirs(fixture.home)).toEqual([]);
      expect(result.stderr).toContain("a directory under ~/.flair/data cannot be read");
      // find names the directory it could not read, through the link.
      expect(result.stderr).toContain(join(fixture.dataDir, "locked"));
    },
    30_000,
  );
});
