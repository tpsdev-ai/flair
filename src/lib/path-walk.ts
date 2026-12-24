/**
 * path-walk.ts — walk a path one component at a time, following links.
 *
 * The walk yields each directory before it looks up the next component in it,
 * and each link before it follows that link, so the caller sees every directory
 * and link the system passes on the way, those of a link's target included.
 * Yielded paths contain no link above their last component. The walk does not
 * check that a path it enters, or the `end` it arrives at, is a directory.
 *
 * For a missing component, `inLinkTarget` says whether it belongs to the target
 * of a link this walk followed, and `link` is the last link met on the path as
 * written. Links are followed up to `limit` times on one path; the next one is
 * reported instead of followed, so a circle ends. The walk only reads the file
 * system: the caller decides what each step means.
 */
import { lstatSync, readlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import { join, sep } from "node:path";

/** Links followed on one path before it is refused as a circle. */
export const MAX_PATH_WALK_LINKS = 32;

export type PathWalkStep =
  | { kind: "directory"; path: string }
  | { kind: "link"; path: string; st: Stats }
  | { kind: "missing"; path: string; inLinkTarget: boolean; link: string }
  | { kind: "too-many-links"; path: string; limit: number }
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
    yield { kind: "directory", path: current };
    // `current` holds no link, so join resolves a `..` as the system does.
    const next = join(current, pending.shift() as string);
    const inLinkTarget = pending.length >= writtenLeft;
    if (!inLinkTarget) writtenLeft = pending.length;
    let st: Stats;
    try {
      st = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      yield { kind: "missing", path: next, inLinkTarget, link };
      return;
    }
    if (!st.isSymbolicLink()) {
      current = next;
      continue;
    }
    yield { kind: "link", path: next, st };
    links += 1;
    if (links > limit) {
      yield { kind: "too-many-links", path: next, limit };
      return;
    }
    if (!inLinkTarget) link = next;
    const target = readlinkSync(next);
    if (target.startsWith(sep)) current = sep;
    pending.unshift(...partsOf(target));
  }
  yield { kind: "end", path: current };
}
