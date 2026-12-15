- **Check returned ids in search traces offline.** `scripts/search-trace-recompute.mjs`
  compares the ordered ids from the first `filters.limit` entries of `legs.fused`
  with `returned` on eligible `mcp` and `rest` lines. It reports mismatches
  across the selected files and omits query text from output.
