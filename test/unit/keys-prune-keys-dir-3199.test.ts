// flair#3199 item 4: `keys prune --apply` refuses a keys directory (or an
// ancestor of it) that another user could replace, before anything moves.
import { test, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyKeyPrune } from "../../src/cli.ts";
import { PRUNED_DIR_NAME } from "../../src/doctor-client.ts";
import { tempDir } from "../helpers/temp-dir.ts";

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
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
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
  let message = "";
  try {
    applyKeyPrune(keysDir, ENTRIES, STAMP);
  } catch (error) {
    message = (error as Error).message;
  }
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
