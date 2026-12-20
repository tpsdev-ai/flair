- **The single-row reindex refuses a stored-field difference observed at
  either pre-commit check.** A `_reindex` re-PUT builds its row from the row
  read inside its write transaction, and answers 409 `stored_row_changed` when
  that row is missing or a stored field differs from the row the request was
  validated against at either pre-commit check. A concurrent change to `meta`
  or `metadata` in that window is no longer overwritten. A change committed
  after the final confirmation is not covered.
