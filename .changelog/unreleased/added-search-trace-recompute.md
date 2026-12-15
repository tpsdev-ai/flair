- **A script recomputes a search trace's returned ids.** `scripts/search-trace-recompute.mjs`
  derives the ids from the fused leg and the request's limit for non-marker `mcp`
  and `rest` lines with `abstained` and `guarded` false that carry a usable limit,
  fused leg and returned-id array; a line whose `kind` is a string is a marker and
  is never compared. Unless an input error occurs, it reports each compared line
  where the derived ids differ from `returned`; a skipped line is counted under
  the first skip reason that applies. It selects regular files whose names end in
  `.jsonl` and not `.query.jsonl` (any letter case), from the files or trace
  directories named on the command line. A symbolic link supplied as the final
  argument component is rejected. Directory enumeration includes only direct
  regular-file children.
