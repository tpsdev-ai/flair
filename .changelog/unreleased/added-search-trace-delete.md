- **Remove a search trace with its deletion journal.** `scripts/search-trace-delete.mjs`
  validates the journal, removes the switch on the normal deletion path, waits
  for two matching samples of the directory, validates every child, unlinks the
  files and records `pending` and `completed` entries in
  `<dataDir>/search-trace-deletions.jsonl`. The journal holds counts, schema
  versions, build commits, cap observations and an observed reason (`cap`,
  `total` or `unknown`), never query text, query hashes, ids or key bytes.
