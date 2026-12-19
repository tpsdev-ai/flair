- **Remove a search trace with its deletion journal.** `scripts/search-trace-delete.mjs`
  validates the journal, removes the switch on the normal deletion path, waits
  for two matching samples of the directory, checks the directory's state
  before and after retry settling, validates every child, unlinks the files and
  records `pending` and `completed` entries in
  `<dataDir>/search-trace-deletions.jsonl`. The journal holds counts, the schema
  versions and build commits selected from trace records, cap observations and
  an observed reason (`cap`, `total` or `unknown`), and excludes query text,
  query hashes, search, agent and result ids and key bytes from trace-derived
  fields.
