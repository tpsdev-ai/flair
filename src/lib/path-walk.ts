/**
 * path-walk.ts — walk a path one component at a time, following links.
 *
 * Every component is lstat'ed once. The walk yields the directory it is about
 * to enter, then the entry it met; a link reports its target and the walk
 * continues at the target, so the caller sees every directory and link the
 * system passes on the way as well. `inLinkTarget` tells the caller whether an
 * entry belongs to the path of a link this walk followed; `final` marks the
 * last component of the caller's path as written. `link` is the last link the
 * caller met on the written path, for a message about its target.
 *
 * Links are followed up to `limit` times on one path; a longer chain is
 * reported instead of followed, so a circle ends. The caller decides what an
 * entry means: the walk only reads the file system and reports what it sees.
 */
import { lstatSync, readlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import { join, sep } from "node:path";

/** Links followed on one path before it is refused as a circle. */
export const MAX_PATH_WALK_LINKS = 32;

export type PathWalkStep =
  | { kind: "directory"; path: string; final: boolean }
  | { kind: "entry"; path: string; st: Stats; inLinkTarget: boolean; final: boolean; link: string }
  | { kind: "link"; path: string; st: Stats; inLinkTarget: boolean; final: boolean; link: string }
  | { kind: "missing"; path: string; inLinkTarget: boolean; final: boolean; link: string }
  | { kind: "too-many-links"; path: string; link: string; limit: number }
  | { kind: "end"; path: string };

function partsOf(path: string): string[] {
  return path.split(sep).filter((part) => part !== "" && part !== ".");
}

/** Walk `path` from the root (or the working directory for a relative path). */
export function* walkPathComponents(path: string, limit = MAX_PATH_WALK_LINKS): Generator<PathWalkStep, void, void> {
  const pending = partsOf(path.startsWith(sep) ? path : process.cwd() + sep + path);
  let writtenLeft = pending.length;
  let links = 0;
  let link = "";
  // A path without links; every directory above it was yielded.
  let current: string = sep;
  while (pending.length > 0) {
    yield { kind: "directory", path: current, final: false };
    // `current` holds no link, so join resolves a `..` as the system does.
    const next = join(current, pending.shift() as string);
    const inLinkTarget = pending.length >= writtenLeft;
    if (!inLinkTarget) writtenLeft = pending.length;
    const final = pending.length === 0;
    let st: Stats;
    try {
      st = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      yield { kind: "missing", path: next, inLinkTarget, final, link };
      return;
    }
    if (!st.isSymbolicLink()) {
      yield { kind: "entry", path: next, st, inLinkTarget, final, link };
      current = next;
      continue;
    }
    yield { kind: "link", path: next, st, inLinkTarget, final, link };
    links += 1;
    if (links > limit) {
      yield { kind: "too-many-links", path: next, link, limit };
      return;
    }
    if (!inLinkTarget) link = next;
    const target = readlinkSync(next);
    if (target.startsWith(sep)) current = sep;
    pending.unshift(...partsOf(target));
  }
  yield { kind: "end", path: current };
}
