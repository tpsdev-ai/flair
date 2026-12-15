- **A script recomputes a search trace's returned ids.** `scripts/search-trace-recompute.mjs`
  derives the ids from the fused leg and the request's limit for `mcp` and `rest`
  lines with `abstained` and `guarded` false that carry a usable limit, fused leg
  and returned-id array; it reports each compared line where they differ from
  `returned`, and a line is counted under the first skip reason that applies.
  It selects regular files whose names end in `.jsonl` and not `.query.jsonl`
  (any letter case), from the files or trace directories named on the command
  line, and does not follow symbolic links.
