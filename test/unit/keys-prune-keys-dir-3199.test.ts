// flair#3199 item 4: `keys prune --apply` refuses a keys directory, or an
// ancestor on its real path, that the POSIX ownership and mode-bit checks
// reject, before anything moves.
import { mock, test, expect } from "bun:test";
import * as realFs from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";

/** Paths seen through the installed `readdirSync` wrapper since it was last cleared. */
const scannedDirs: string[] = [];
const realReaddirSync = realFs.readdirSync;
mock.module("node:fs", () => ({
  ...realFs,
  readdirSync: ((...args: Parameters<typeof realFs.readdirSync>) => {
    scannedDirs.push(String(args[0]));
    return realReaddirSync(...args);
  }) as typeof realFs.readdirSync,
}));

const { applyKeyPrune, resolvePruneKeysDir, program } = await import("../../src/cli.ts");
const { PRUNED_DIR_NAME } = await import("../../src/doctor-client.ts");
const {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync,
} = realFs;
import { tempDir as scratchDir } from "../helpers/temp-dir.ts";

/** A scratch directory with its real path resolved, so a test host whose temp
 *  directory is reached through a symlink (macOS `/var` -> `/private/var`)
 *  builds fixture paths the code under test can compare by string. */
function tempDir(prefix: string): string {
  return realpathSync(scratchDir(prefix));
}

const NAME = "stale-agent.key";
const ENTRIES = [{ name: NAME, class: "stale" as const, reason: "fixture" }];
const STAMP = "2026-11-30";

function keysDirIn(parent: string): string {
  const keysDir = join(parent, "keys");
  mkdirSync(keysDir, { mode: 0o700 });
  chmodSync(keysDir, 0o700);
  writeFileSync(join(keysDir, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
  return keysDir;
}

test.skipIf(process.platform === "win32")("a group-writable ancestor without the sticky bit refuses and moves nothing", () => {
  const root = tempDir("keys-prune-ancestor-");
  const ancestor = join(root, "shared");
  mkdirSync(ancestor);
  chmodSync(ancestor, 0o770);
  const keysDir = keysDirIn(ancestor);
  expect(() => applyKeyPrune(keysDir, ENTRIES, STAMP)).toThrow(
    `${ancestor} is an ancestor of the keys directory`,
  );
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("a sticky world-writable ancestor is allowed", () => {
  const root = tempDir("keys-prune-ancestor-sticky-");
  const ancestor = join(root, "shared");
  mkdirSync(ancestor);
  chmodSync(ancestor, 0o1777);
  const keysDir = keysDirIn(ancestor);
  const { moved } = applyKeyPrune(keysDir, ENTRIES, STAMP);
  expect(moved.map((m) => m.name)).toEqual([NAME]);
  expect(readdirSync(join(keysDir, PRUNED_DIR_NAME, STAMP))).toEqual([NAME]);
});

test.skipIf(process.platform === "win32")("a group-writable keys directory refuses before creating anything", () => {
  const root = tempDir("keys-prune-dir-group-");
  const keysDir = keysDirIn(root);
  chmodSync(keysDir, 0o770);
  const before = modesOf([keysDir, root]);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(modesOf([keysDir, root])).toEqual(before);
  expect(message).toContain(keysDir);
  expect(message).toContain("chmod go-w");
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("an other-writable keys directory refuses before creating anything", () => {
  const root = tempDir("keys-prune-dir-other-");
  const keysDir = keysDirIn(root);
  chmodSync(keysDir, 0o703);
  const before = modesOf([keysDir, root]);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(modesOf([keysDir, root])).toEqual(before);
  expect(message).toContain(keysDir);
  expect(message).toContain("chmod go-w");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("a symlinked keys directory refuses and points at --keys-dir", () => {
  const root = tempDir("keys-prune-dir-link-");
  const real = join(root, "real");
  mkdirSync(real, { mode: 0o700 });
  chmodSync(real, 0o700);
  writeFileSync(join(real, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
  const link = join(root, "keys");
  symlinkSync(real, link);
  let message = "";
  try {
    applyKeyPrune(link, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(link);
  expect(message).toContain("is a symlink");
  expect(message).toContain("--keys-dir");
  expect(existsSync(join(real, NAME))).toBe(true);
  expect(existsSync(join(real, PRUNED_DIR_NAME))).toBe(false);
});

// ─── C1: a symlinked keys directory written through the enumerated spellings (P1) ───

test.skipIf(process.platform === "win32")("a symlinked keys directory written as link, link/, link//, link/. or link/./ is refused and moves nothing (covers the enumerated spellings)", () => {
  for (const spelling of ["", "/", "//", "/.", "/./"]) {
    const root = tempDir("keys-prune-link-spelling-");
    const real = join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    chmodSync(real, 0o700);
    writeFileSync(join(real, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
    const link = join(root, "keys");
    symlinkSync(real, link);
    const written = `${link}${spelling}`;
    let message = "";
    try {
      applyKeyPrune(resolvePruneKeysDir(written), ENTRIES, STAMP);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("is a symlink");
    expect(message).toContain("nothing was moved");
    expect(existsSync(join(real, NAME))).toBe(true);
    expect(existsSync(join(root, PRUNED_DIR_NAME))).toBe(false);
    expect(existsSync(join(real, PRUNED_DIR_NAME))).toBe(false);
  }
});

// ─── C1: a keys directory written through a symlinked parent (P1b) ──────────

function symlinkedParentLayout(): { root: string; written: string; canonical: string } {
  const root = tempDir("keys-prune-link-parent-");
  const shared = join(root, "shared");
  const safe = join(root, "safe");
  const real = join(safe, "real");
  mkdirSync(shared, { mode: 0o700 });
  chmodSync(shared, 0o770);
  mkdirSync(safe, { mode: 0o700 });
  chmodSync(safe, 0o700);
  mkdirSync(real, { mode: 0o700 });
  chmodSync(real, 0o700);
  const link = join(shared, "link");
  symlinkSync(real, link);
  const keysDir = join(real, "keys");
  mkdirSync(keysDir, { mode: 0o700 });
  chmodSync(keysDir, 0o700);
  writeFileSync(join(keysDir, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
  return { root, written: join(shared, "link", "keys"), canonical: join(realpathSync(root), "safe", "real", "keys") };
}

test.skipIf(process.platform === "win32")("eligible key files of a keys directory reached through a symlinked parent are archived beneath its canonical path", () => {
  const { written, canonical } = symlinkedParentLayout();
  expect(resolvePruneKeysDir(written)).toBe(canonical);

  const renames: Array<[string, string]> = [];
  const recorder = (from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => {
    renames.push([String(from), String(to)]);
    renameSync(from, to);
  };
  const { moved } = applyKeyPrune(canonical, ENTRIES, STAMP, recorder);
  expect(moved.map((m) => m.name)).toEqual([NAME]);
  expect(renames.length).toBeGreaterThan(0);
  for (const [from, to] of renames) {
    expect(from.startsWith(canonical)).toBe(true);
    expect(to.startsWith(canonical)).toBe(true);
    expect(from).not.toContain("shared/link");
    expect(to).not.toContain("shared/link");
  }
  expect(moved[0].movedTo.startsWith(canonical)).toBe(true);
  expect(moved[0].movedTo).not.toContain("shared/link");
});

test.skipIf(process.platform === "win32")("applyKeyPrune refuses the written path that resolves elsewhere, and moves nothing", () => {
  const { written, canonical } = symlinkedParentLayout();
  let message = "";
  try {
    applyKeyPrune(written, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(`resolves to ${canonical}`);
  expect(message).toContain(`not ${written}`);
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(canonical, NAME))).toBe(true);
  expect(existsSync(join(canonical, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("`keys prune --apply` prints the canonical path and archives there", async () => {
  const { written, canonical } = symlinkedParentLayout();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    return new Response(JSON.stringify({ error: url.includes("/Agent/") ? "unknown_agent" : "not found" }), {
      status: url.includes("/Agent/") ? 401 : 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await program.parseAsync(["keys", "prune", "--apply", "--keys-dir", written, "--instance", "http://127.0.0.1:19926"], { from: "user" });
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
  }
  const out = lines.join("\n");
  expect(out).toContain(`Keys directory: ${canonical}`);
  expect(out).not.toContain("shared/link");
  const archived = readdirSync(join(canonical, PRUNED_DIR_NAME));
  expect(archived).toHaveLength(1);
  expect(readdirSync(join(canonical, PRUNED_DIR_NAME, archived[0]))).toContain(NAME);
});

test.skipIf(process.platform === "win32")("`keys prune --apply` scans the canonical directory when the written path has a symlinked parent", async () => {
  const { written, canonical } = symlinkedParentLayout();
  scannedDirs.length = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "unknown_agent" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;
  const realLog = console.log;
  console.log = () => {};
  try {
    await program.parseAsync(["keys", "prune", "--apply", "--keys-dir", written, "--instance", "http://127.0.0.1:19926"], { from: "user" });
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
  }
  expect(scannedDirs).not.toContain(written);
  expect(scannedDirs.filter((dir) => dir === canonical).length).toBeGreaterThan(0);
});

test.skipIf(process.platform === "win32")("a keys directory written as . or ending in .. is refused and nothing moves", () => {
  const root = tempDir("keys-prune-dot-");
  writeFileSync(join(root, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
  let dotMessage = "";
  try {
    applyKeyPrune(".", ENTRIES, STAMP);
  } catch (error) {
    dotMessage = (error as Error).message;
  }
  expect(dotMessage).toContain("pass the keys directory's path");
  expect(dotMessage).toContain("nothing was moved");

  const parentOf = `${root}/nested/..`;
  let dotDotMessage = "";
  try {
    applyKeyPrune(parentOf, ENTRIES, STAMP);
  } catch (error) {
    dotDotMessage = (error as Error).message;
  }
  expect(dotDotMessage).toContain("pass the keys directory's path");
  expect(dotDotMessage).toContain("nothing was moved");
  expect(existsSync(join(root, NAME))).toBe(true);
  expect(existsSync(join(root, PRUNED_DIR_NAME))).toBe(false);
});

// ─── P2: not a directory, foreign owner on the keys directory or an ancestor ─

function fakeStats(over: { uid?: number; mode?: number; dir?: boolean }): Stats {
  return {
    isSymbolicLink: () => false,
    isDirectory: () => over.dir ?? true,
    uid: over.uid ?? (process.getuid ? process.getuid() : 0),
    mode: over.mode ?? (0o40000 | 0o700),
  } as unknown as Stats;
}

test.skipIf(process.platform === "win32")("a keys path that is a regular file is refused, names it, and moves nothing", () => {
  const root = tempDir("keys-prune-file-");
  const file = join(root, "keys");
  writeFileSync(file, "not a directory");
  let message = "";
  try {
    applyKeyPrune(file, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(`${file} is not a directory`);
  expect(message).toContain("point --keys-dir at a real directory");
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(root, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("a keys directory owned by another uid is refused with its remedy, and nothing moves", () => {
  if (typeof process.getuid !== "function") return;
  const root = tempDir("keys-prune-dir-foreign-");
  const keysDir = keysDirIn(root);
  const uid = process.getuid();
  const injected = (path: string): Stats =>
    path === keysDir ? fakeStats({ uid: uid + 1 }) : lstatSync(path);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP, renameSync, chmodSync, injected);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(`${keysDir} is not owned by the current user`);
  expect(message).toContain("a directory this user owns");
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("a non-root foreign-owned ancestor is refused, names it, and moves nothing", () => {
  if (typeof process.getuid !== "function") return;
  const root = tempDir("keys-prune-ancestor-foreign-");
  const ancestor = join(root, "shared");
  mkdirSync(ancestor);
  chmodSync(ancestor, 0o700);
  const keysDir = keysDirIn(ancestor);
  const uid = process.getuid();
  const injected = (path: string): Stats =>
    path === ancestor ? fakeStats({ uid: uid + 1 }) : lstatSync(path);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP, renameSync, chmodSync, injected);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(`${ancestor} is an ancestor of the keys directory and is not owned`);
  expect(message).toContain("not owned by the current user or root");
  expect(message).toContain("choose a keys directory under a parent this user owns");
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

// ─── P3: ancestors two levels up and through a symlinked parent ──────────────

function modesOf(paths: string[]): number[] {
  return paths.map((p) => statSync(p).mode);
}

test.skipIf(process.platform === "win32")("a group-writable grandparent is refused, names it and its remedy", () => {
  const root = tempDir("keys-prune-grandparent-");
  const grandparent = join(root, "gp");
  mkdirSync(grandparent);
  chmodSync(grandparent, 0o770);
  const middle = join(grandparent, "mid");
  mkdirSync(middle);
  chmodSync(middle, 0o700);
  const keysDir = keysDirIn(middle);
  chmodSync(keysDir, 0o750);
  const tracked = [keysDir, middle, grandparent, root];
  const before = modesOf(tracked);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(modesOf(tracked)).toEqual(before);
  expect(message).toContain(grandparent);
  expect(message).toContain("is an ancestor of the keys directory");
  expect(message).toContain(`chmod go-w '${grandparent}'`);
  expect(message).toContain("nothing was moved");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("an other-writable ancestor is refused and moves nothing", () => {
  const root = tempDir("keys-prune-ancestor-other-");
  const ancestor = join(root, "shared");
  mkdirSync(ancestor);
  chmodSync(ancestor, 0o703);
  const keysDir = keysDirIn(ancestor);
  const tracked = [keysDir, ancestor, root];
  const before = modesOf(tracked);
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(modesOf(tracked)).toEqual(before);
  expect(message).toContain(ancestor);
  expect(message).toContain("has a group or other write bit (mode 0703) and has no sticky bit");
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("an ancestor reached through a symlinked parent is named by its real path", () => {
  const root = tempDir("keys-prune-ancestor-link-");
  const a = join(root, "a");
  const b = join(root, "b");
  const real = join(b, "real");
  mkdirSync(a, { mode: 0o700 });
  mkdirSync(b, { mode: 0o700 });
  chmodSync(b, 0o770);
  mkdirSync(real, { mode: 0o700 });
  chmodSync(real, 0o700);
  symlinkSync(real, join(a, "link"));
  const keysDir = join(real, "keys");
  mkdirSync(keysDir, { mode: 0o700 });
  chmodSync(keysDir, 0o700);
  writeFileSync(join(keysDir, NAME), Buffer.alloc(32, 3), { mode: 0o600 });
  const written = join(a, "link", "keys");
  const tracked = [keysDir, real, b, a, root];
  const before = modesOf(tracked);
  let message = "";
  try {
    applyKeyPrune(resolvePruneKeysDir(written), ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(modesOf(tracked)).toEqual(before);
  expect(message).toContain(`${realpathSync(b)} is an ancestor`);
  expect(message).not.toContain(join(a, "link"));
  expect(existsSync(join(keysDir, NAME))).toBe(true);
  expect(existsSync(join(keysDir, PRUNED_DIR_NAME))).toBe(false);
});

test.skipIf(process.platform === "win32")("a keys directory at 0750 is accepted, archives as before, and keeps its mode", () => {
  const root = tempDir("keys-prune-dir-0750-");
  const keysDir = keysDirIn(root);
  chmodSync(keysDir, 0o750);
  const { moved } = applyKeyPrune(keysDir, ENTRIES, STAMP);
  expect(moved.map((m) => m.name)).toEqual([NAME]);
  expect(readdirSync(join(keysDir, PRUNED_DIR_NAME, STAMP))).toEqual([NAME]);
  expect(statSync(keysDir).mode & 0o777).toBe(0o750);
});
