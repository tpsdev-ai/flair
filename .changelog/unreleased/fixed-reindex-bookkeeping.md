- **A single-memory reindex keeps the fields the request leaves out, and refuses to write over a memory that differs or changed.** ([#3482](https://github.com/tpsdev-ai/flair/pull/3482), [#3478](https://github.com/tpsdev-ai/flair/pull/3478), [#3455](https://github.com/tpsdev-ai/flair/pull/3455), [#3487](https://github.com/tpsdev-ai/flair/pull/3487))
  This is an administrator's `PUT /Memory/<id>` with `_reindex: true`. It keeps an omitted `contentHash`, `retrievalCount`, `lastRetrieved` and `usageCount`, and the stored id in the form it has when the body names none. A `meta` or `metadata` of `null` for a memory that has no such field answers 409 `reindex_would_change_row`. When the memory changes or goes before the commit, the answer is 409 `stored_row_changed` and nothing is stored.
  Empty vectors are stored as null. After a successful signed `PUT` by id, automatic embedding backfill can replace missing vectors or short vectors and their model stamps.

  > **Heads-up:** a `PUT /Memory/<id>` with `_reindex: true` that changes only one of
  > `embedding` and `embeddingModel` answers 409, unless both stored values are null
  > or absent. Omit both to keep the pair, send both to replace it, or send two nulls
  > to clear it.
