/**
 * search-trace-names.ts — CLI-side copy of the search trace's directory and
 * switch-file names (flair#3405).
 *
 * INLINED, not imported from resources/: cross-boundary imports from src/
 * into resources/ do not survive npm packaging (tsconfig.cli.json compiles
 * with `rootDir: "src"`). Same reason as stamp-outstanding.ts. Canonical
 * module: resources/search-trace.ts; test/unit/snapshot-search-trace-3405.test.ts
 * pins the two copies equal so drift fails CI.
 */

export const SEARCH_TRACE_DIR = "search-trace";
export const SEARCH_TRACE_MARKER = "search-trace.on";
