- **Single-row Memory reindexing rejects `null` for an absent `meta` or `metadata` field.** ([#3455](https://github.com/tpsdev-ai/flair/pull/3455))
  An otherwise valid administrator `PUT /Memory/<id>` with `_reindex: true` returns HTTP 409 `reindex_would_change_row` in this case.
