/**
 * path-id.ts — which row a path under a table names (flair#3562).
 *
 * Harper's `Resource.parsePath` cuts an id at its first dot when the text after
 * that dot is a content type (`json`, `csv`, `cbor`, `msgpack`, or a name every
 * JavaScript object has, such as `constructor`) or a column of the table, and
 * addresses the row named before the dot. A write to `x.json` then reaches the
 * row `x`.
 *
 * Every exported table class therefore sets its own `parsePath`, and so do the
 * feeds FeedMemories, whose POST writes the Memory row the path names, and
 * FeedSouls (test/unit/path-id-coverage-3562.test.ts checks each class):
 *
 *   - `static parsePath = wholePathId;` — the path is the row id.
 *   - Memory alone calls Harper's `parsePath` without the request context. Harper
 *     looks for a content type only when it is given one, so a content-type name
 *     stays in the id, and a column after the dot is still cut off: Memory has
 *     its own rule for such a path (memory-id-guard.ts).
 *
 * A caller asks for a content type with the `Accept` header.
 *
 * PURE: no imports and no I/O.
 */

/** The path under a table is the row id, whatever it ends with. */
export function wholePathId(path: string): string {
  return path;
}
