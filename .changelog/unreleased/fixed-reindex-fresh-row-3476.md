- **Single-row Memory reindexing returns HTTP 409 `stored_row_changed` if a pre-commit check detects a changed or missing row.** ([#3478](https://github.com/tpsdev-ai/flair/pull/3478))
  Both checks include `meta` and `metadata`. Changes after the final check are outside this protection.
