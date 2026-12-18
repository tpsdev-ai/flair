- **Remove a search trace with its deletion journal.** `scripts/search-trace-delete.mjs`
  removes the switch first, waits for two matching samples of the directory,
  validates every child, unlinks the files and records `pending` and `completed`
  entries in `<dataDir>/search-trace-deletions.jsonl`. The journal holds counts,
  schema versions, build commits and an observed removal reason, never query
  text, query hashes, ids or key bytes.
