- **Ordinary physical Memory DELETE preserves a replacement committed before removal with a version strictly above the highest Memory or pointer version read.**
  The refusal is 409 `delete_not_applied`, `stored_row_changed` or `owner_changed`. Unconfirmed history or pointer cleanup returns 500 `delete_compensation_failed`.
