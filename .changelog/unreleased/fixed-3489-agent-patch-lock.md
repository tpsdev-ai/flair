- **An agent's own PATCH no longer overwrites a newer administrator change.**
  The ordinary `PATCH /Agent/<id>` now decides and writes under the id's write
  lock, in a transaction it owns, on a row it reads there; a staged write
  applies only to the version that read saw.

  > **Heads-up:** a PATCH that sends `role` together with `admin: false` for a
  > principal that was just made an administrator is refused with 403 now (it
  > was answered 204 without effect). A PATCH can also answer `503 agent_busy`,
  > `503 agent_lock_unavailable`, `503 write_outcome_unknown` or
  > `409 stored_row_changed`, and `PATCH /Agent/` without an id answers
  > `400 agent_patch_requires_id`.
