// flair#3199 item 4: a key is archived only into the directory that passed its
// check; the move re-verifies that path against the identity recorded there.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyKeyPrune } from "../../src/cli.ts";
import { tempDir } from "../helpers/temp-dir.ts";

test.skipIf(process.platform === "win32")("an archive directory replaced after its check leaves the key at its original path and names the path", () => {
  const root = tempDir("keys-prune-dest-3199-");
  const keysDir = join(root, "keys");
  mkdirSync(keysDir, { mode: 0o700 });
  const keyPath = join(keysDir, "stale-agent.key");
  writeFileSync(keyPath, Buffer.alloc(32, 3), { mode: 0o600 });
  const unchecked = join(root, "unchecked");
  mkdirSync(join(unchecked, "2026-11-30"), { recursive: true, mode: 0o755 });
  const prunedDir = join(keysDir, ".pruned");
  let calls = 0;
  // Replace the archive path between the check and the first move, then let the
  // real rename run through the replacement.
  const move = (from: string, to: string) => {
    if (calls++ === 0) {
      renameSync(prunedDir, join(root, "checked-archive"));
      symlinkSync(unchecked, prunedDir);
    }
    renameSync(from, to);
  };
  let message = "";
  try {
    applyKeyPrune(keysDir, [{ name: "stale-agent.key", class: "stale", reason: "fixture" }], "2026-11-30", move as any);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(prunedDir);
  expect(message).toContain("changed after it was checked");
  expect(readFileSync(keyPath)).toEqual(Buffer.alloc(32, 3));
  expect(existsSync(join(unchecked, "2026-11-30", "stale-agent.key"))).toBe(false);
  expect(readdirSync(join(unchecked, "2026-11-30"))).toEqual([]);
});
