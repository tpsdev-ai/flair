- **An agent's own PATCH no longer undoes an administrator's promotion,
  demotion or deactivation of it that commits while the PATCH waits.** The
  ordinary `PATCH /Agent/<id>` now decides and writes under the id's write
  lock, in a transaction it owns, on a row it reads there. If another write
  changes or deletes that row before the PATCH commits, the PATCH answers 409
  and the other write stands.

  > **Heads-up:** an agent's own PATCH that sends `role` together with
  > `admin: false` is refused with 403 when the agent was made an administrator
  > while the PATCH waited (it was answered 204, and could undo that change).
  > When a PATCH and another change made under the lock write the same field,
  > the one that takes the lock last stands, whichever arrived first. A PATCH can also
  > answer `503 agent_busy`, `503 agent_lock_unavailable`,
  > `503 write_outcome_unknown`, `409 stored_row_changed` or
  > `500 agent_write_not_applied`, and `PATCH /Agent/` without an id answers
  > `400 agent_patch_requires_id`.
