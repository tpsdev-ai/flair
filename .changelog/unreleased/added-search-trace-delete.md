- **Remove a search trace with its deletion journal.** `scripts/search-trace-delete.mjs`
  removes the switch, waits for the directory to settle, validates every child,
  unlinks the files and records `pending` and `completed` entries in
  `<dataDir>/search-trace-deletions.jsonl`. The journal holds counts and build
  metadata, never query text, hashes, ids or key bytes.
