- **Memory DELETE pins its transaction timestamp to the newest version read, or the next number above it when that row came from another node.**
  A DELETE of a row whose writer's clock is ahead answers 409 `delete_not_applied`. The refusal is 409 `delete_not_applied`, `stored_row_changed` or `owner_changed`. Unconfirmed history or pointer cleanup returns 500 `delete_compensation_failed`.
