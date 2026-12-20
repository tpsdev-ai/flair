- **`scripts/search-trace-delete.mjs` removes a search trace and records the deletion.** ([#3453](https://github.com/tpsdev-ai/flair/pull/3453))
  The script checks the journal, removes the switch and validates the trace files before deletion. A normal deletion records `pending` and `completed` in `<dataDir>/search-trace-deletions.jsonl`.

  > **Heads-up:** From the root of a source checkout, run `node scripts/search-trace-delete.mjs <dataDir>`. Restart Flair before enabling another capture after deletion.
