- **An agent's own PATCH no longer undoes an administrator's promotion, demotion or deactivation of it that commits while the PATCH waits.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  The ordinary `PATCH /Agent/<id>` now decides and writes under the lock for that
  agent, on the record it reads there. If another write changes or deletes that
  record before the PATCH commits, the PATCH answers 409 and the other write
  stands.

  > **Heads-up:** an agent's own PATCH that sends `role` together with
  > `admin: false` is refused with 403 when the agent was made an administrator
  > while the PATCH waited (it was answered 204, and could undo that change).
  > When a PATCH and another change made under the lock write the same field,
  > the one that takes the lock last stands, whichever arrived first.
  > `PATCH /Agent/` without an id answers `400 agent_patch_requires_id`. The other
  > new answers are in the entry on changes to one agent's record.
