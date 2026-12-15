- **A script recomputes a search trace's returned ids.** `scripts/search-trace-recompute.mjs`
  derives the ids from the fused leg and the request's limit for `mcp` and `rest`
  lines that did not abstain or run guarded and whose line carries a usable limit
  and fused leg; it reports each compared line where they differ from `returned`.
  It reads line files only, and never opens a query file.
