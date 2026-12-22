- **Ordinary physical Memory DELETE preserves replacements committed before removal with versions strictly above the maximum version of Memory and any live pointer row being removed.**
  The refusal is 409 `delete_not_applied`, `stored_row_changed` or `owner_changed`. Unconfirmed history or pointer cleanup returns 500 `delete_compensation_failed`.
