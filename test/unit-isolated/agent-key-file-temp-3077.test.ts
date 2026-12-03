/**
 * agent-key-file-temp-3077.test.ts — flair#3077 slice A.
 *
 * Two promises of the key-file helper, observed at the module boundary rather
 * than through a hook:
 *   - a temp name that already exists is retried with a new random suffix, and
 *     the occupying entry is never unlinked or changed; after the retry bound
 *     the call throws and still leaves the occupying entry alone.
 *   - a key with group or world bits is refused with no read call on the opened
 *     descriptor before the refusal.
 *   - a cleanup that fails once is retried, and the refusal reports whether
 *     cleanup unlinked the path.
 *
 * Isolated: this file owns its `node:crypto` and `node:fs` mocks (only
 * `randomBytes`, `readFileSync`, `fsyncSync`, `linkSync`, `lstatSync` and
 * `unlinkSync` are replaced; every other export is the real one), because the
 * seams are inside src/lib/agent-key-file.ts.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { basename, join } from "node:path";
import { tempDir as createdTempDir } from "../helpers/temp-dir.ts";
import { withHome } from "../../src/lib/home.ts";

const realCrypto = require("node:crypto") as typeof import("node:crypto");
const realFs = require("node:fs") as typeof import("node:fs");

/** Canonical so a written path and a resolved path agree when the OS temp dir
 *  itself sits behind a symlink (for example /var -> /private/var). */
function tempDir(prefix: string): string {
  return realFs.realpathSync(createdTempDir(prefix));
}

let nextFill = 1;
let constantFill: number | null = null;
let randomCalls = 0;

mock.module("node:crypto", () => ({
  ...realCrypto,
  randomBytes: (size: number) => {
    randomCalls += 1;
    const fill = constantFill ?? nextFill++;
    return Buffer.alloc(size, fill);
  },
}));

let readFileSyncCalls = 0;
let publicationEvents: string[] = [];
let syncFailure = false;
const unlinkFailures = new Map<string, number>();
// Owner reported by lstatSync for these paths; every other path keeps its real owner.
const lstatOwners = new Map<string, number>();

mock.module("node:fs", () => ({
  ...realFs,
  fsyncSync: (fd: number) => {
    publicationEvents.push("fsync");
    if (syncFailure) throw new Error("fixture fsync failure");
    realFs.fsyncSync(fd);
  },
  linkSync: (existingPath: string, newPath: string) => {
    publicationEvents.push("link");
    realFs.linkSync(existingPath, newPath);
  },
  lstatSync: ((...args: Parameters<typeof realFs.lstatSync>) => {
    const st = realFs.lstatSync(...args);
    const uid = lstatOwners.get(String(args[0]));
    if (st === undefined || uid === undefined) return st;
    return new Proxy(st, {
      get: (target, key) => {
        if (key === "uid") return uid;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as typeof realFs.lstatSync,
  readFileSync: ((...args: Parameters<typeof realFs.readFileSync>) => {
    readFileSyncCalls += 1;
    return realFs.readFileSync(...args);
  }) as typeof realFs.readFileSync,
  unlinkSync: ((path: Parameters<typeof realFs.unlinkSync>[0]) => {
    const remaining = unlinkFailures.get(String(path)) ?? 0;
    if (remaining > 0) {
      unlinkFailures.set(String(path), remaining - 1);
      throw new Error("fixture unlink failure");
    }
    realFs.unlinkSync(path);
  }) as typeof realFs.unlinkSync,
}));

const { createAgentKeyFile, ensureAgentKeysDir, readExistingAgentKey, setAgentKeyFileTestHooks } = await import(
  "../../src/lib/agent-key-file.ts"
);

beforeEach(() => {
  nextFill = 1;
  constantFill = null;
  randomCalls = 0;
  readFileSyncCalls = 0;
  publicationEvents = [];
  syncFailure = false;
  unlinkFailures.clear();
  lstatOwners.clear();
});

function keysDir(): string {
  return join(tempDir("flair-keyfile-temp-3077-"), "keys");
}

function tempName(dir: string, name: string, fill: number): string {
  return join(dir, `.${name}.tmp-${Buffer.alloc(8, fill).toString("hex")}`);
}

function tempEntries(dir: string): string[] {
  return realFs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
}

describe("flair#3077 — a temp name this call did not create is never unlinked", () => {
  test("a taken temp name is retried, the occupying entry survives byte-identical and the key is created", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyPath = join(dir, "agent.key");
    const occupantPath = tempName(dir, "agent.key", 1);
    const occupant = Buffer.from("another call's temp file");
    realFs.writeFileSync(occupantPath, occupant, { mode: 0o600 });
    const seed = Buffer.alloc(32, 5);

    createAgentKeyFile(keyPath, seed);

    expect(realFs.readFileSync(occupantPath).equals(occupant)).toBe(true);
    expect(realFs.readFileSync(keyPath).equals(seed)).toBe(true);
    expect(tempEntries(dir)).toEqual([basename(occupantPath)]);
  });

  test("a temp name taken on every attempt throws after the bound and leaves the occupying entry alone", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyPath = join(dir, "agent.key");
    const occupantPath = tempName(dir, "agent.key", 9);
    const occupant = Buffer.from("another call's temp file");
    realFs.writeFileSync(occupantPath, occupant, { mode: 0o600 });
    constantFill = 9;

    let code: string | undefined;
    try {
      createAgentKeyFile(keyPath, Buffer.alloc(32, 5));
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }

    expect(code).toBe("EEXIST");
    expect(randomCalls).toBe(5);
    expect(realFs.readFileSync(occupantPath).equals(occupant)).toBe(true);
    expect(realFs.existsSync(keyPath)).toBe(false);
    expect(tempEntries(dir)).toEqual([basename(occupantPath)]);
  });
});

describe("flair#3077 — the wide-mode refusal happens before a read", () => {
  test("a key with group or world bits is refused with no readFileSync call", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyPath = join(dir, "wide.key");
    realFs.writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    realFs.chmodSync(keyPath, 0o644);
    readFileSyncCalls = 0;

    expect(() => readExistingAgentKey(keyPath)).toThrow(/chmod 600 /);

    expect(readFileSyncCalls).toBe(0);
  });
});

describe("flair#3077 — sync before publication", () => {
  test("the temp file is fsynced before the publication link", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyPath = join(dir, "synced.key");
    const seed = Buffer.alloc(32, 5);
    publicationEvents = [];

    createAgentKeyFile(keyPath, seed);

    // The temp file is fsynced, then linked; on POSIX the new key's directory is
    // fsynced after publication (flair#3152). Windows cannot sync a directory.
    expect(publicationEvents).toEqual(process.platform === "win32" ? ["fsync", "link"] : ["fsync", "link", "fsync"]);
    expect(realFs.readFileSync(keyPath).equals(seed)).toBe(true);
    expect(tempEntries(dir)).toHaveLength(0);
  });

  test("a throwing fsync leaves no published key or temp file", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyPath = join(dir, "sync-failure.key");
    publicationEvents = [];
    syncFailure = true;

    expect(() => createAgentKeyFile(keyPath, Buffer.alloc(32, 5))).toThrow("fixture fsync failure");

    expect(publicationEvents).toEqual(["fsync"]);
    expect(realFs.existsSync(keyPath)).toBe(false);
    expect(tempEntries(dir)).toHaveLength(0);
  });
});

describe("flair#3138 — cleanup reports the final outcome", () => {
  // The keys directory is swapped after the link; a hard link to the published
  // key puts the same inode at the checked path, so the identity check passes
  // and only the unlink can fail.
  function swapKeysDirKeepingKey(dir: string, keyName: string): void {
    const keyPath = join(dir, keyName);
    const moved = `${dir}.moved`;
    setAgentKeyFileTestHooks({
      afterPublish: () => {
        realFs.renameSync(dir, moved);
        realFs.mkdirSync(dir, { mode: 0o700 });
        realFs.linkSync(join(moved, keyName), keyPath);
      },
    });
  }

  test("a removal that fails once is retried, and the refusal reports the path unlinked", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyName = "changed.key";
    const keyPath = join(dir, keyName);
    unlinkFailures.set(keyPath, 1);
    swapKeysDirKeepingKey(dir, keyName);
    let caught: unknown;
    try {
      createAgentKeyFile(keyPath, Buffer.alloc(32, 4));
    } catch (error) {
      caught = error;
    } finally {
      setAgentKeyFileTestHooks(undefined);
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(`cleanup unlinked ${keyPath}`);
    expect(realFs.existsSync(keyPath)).toBe(false);
  });

  test("a removal that fails again on the retry is reported as not unlinked", () => {
    const dir = keysDir();
    ensureAgentKeysDir(dir);
    const keyName = "kept.key";
    const keyPath = join(dir, keyName);
    unlinkFailures.set(keyPath, 2);
    swapKeysDirKeepingKey(dir, keyName);
    let caught: unknown;
    try {
      createAgentKeyFile(keyPath, Buffer.alloc(32, 4));
    } catch (error) {
      caught = error;
    } finally {
      setAgentKeyFileTestHooks(undefined);
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(`cleanup did not unlink ${keyPath}`);
    expect(realFs.existsSync(keyPath)).toBe(true);
  });
});

describe("flair#3138 — an ancestor in flair's home that the current user does not own", () => {
  // A group-writable ~/.flair whose owner lstatSync reports as `uid`; the test
  // home keeps its real owner.
  function flairHomeOwnedBy(uid: number): { home: string; flairDir: string; realFlairDir: string } {
    const home = tempDir("flair-keyfile-temp-3077-");
    const flairDir = join(home, ".flair");
    realFs.mkdirSync(flairDir);
    realFs.chmodSync(flairDir, 0o775);
    const realFlairDir = realFs.realpathSync(flairDir);
    lstatOwners.set(flairDir, uid);
    lstatOwners.set(realFlairDir, uid);
    return { home, flairDir, realFlairDir };
  }

  test.skipIf(process.platform === "win32")("a group-writable ~/.flair owned by another uid is refused by name and keeps mode 0775", () => {
    if (typeof process.getuid !== "function") return;
    const otherUid = process.getuid() + 1;
    const { home, flairDir, realFlairDir } = flairHomeOwnedBy(otherUid);
    expect(() => withHome(home, () => ensureAgentKeysDir(join(flairDir, "keys")))).toThrow(
      `has ancestor ${realFlairDir} owned by uid ${otherUid} with mode 0775;`,
    );
    expect(realFs.statSync(flairDir).mode & 0o7777).toBe(0o775);
  });

  // Run as root, a root-owned ~/.flair is owned by the current user.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a group-writable ~/.flair owned by root without the sticky bit is refused by name and keeps mode 0775", () => {
    const { home, flairDir, realFlairDir } = flairHomeOwnedBy(0);
    expect(() => withHome(home, () => ensureAgentKeysDir(join(flairDir, "keys")))).toThrow(
      `has ancestor ${realFlairDir} owned by uid 0 with mode 0775;`,
    );
    expect(realFs.statSync(flairDir).mode & 0o7777).toBe(0o775);
  });
});
