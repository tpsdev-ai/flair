- **Remove a search trace with its deletion journal.** `scripts/search-trace-delete.mjs`
  validates the journal, removes the switch on the normal deletion path, waits
  for two matching samples of the directory, re-checks the directory's state
  around every retry sample, validates every child, unlinks the files and
  records `pending` and `completed` entries in
  `<dataDir>/search-trace-deletions.jsonl`. The journal holds counts, schema
  versions, build commits, cap observations and an observed reason (`cap`,
  `total` or `unknown`), and no field written from trace content: no query
  text, query hashes, search, agent or result ids, or key bytes.
