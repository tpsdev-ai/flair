- **`scripts/search-trace-recompute.mjs` checks returned search IDs offline.** ([#3409](https://github.com/tpsdev-ai/flair/pull/3409))
  For eligible `mcp` and `rest` records it compares `returned` with the ordered IDs from the first `filters.limit` entries of `legs.fused` and reports mismatches.
