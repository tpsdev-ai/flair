- **The single-row reindex refuses a row that changed since it was read.** A
  `_reindex` re-PUT builds its row from the row read inside its write
  transaction, and answers 409 `stored_row_changed` when that row differs from
  the row the request was validated against. A concurrent change to `meta`,
  `metadata` or another stored field is no longer overwritten.
