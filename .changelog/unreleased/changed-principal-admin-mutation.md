- **`POST /AgentAdminMutation` writes a principal's status and trust tier under the Agent write lock.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  The endpoint is added; the CLI does not call it yet. Its `status` and
  `promote` commands write the row under the per-principal Agent write lock, and
  its `recheck` command clears a fenced id after an administrator reads the
  principal's state. When a write's outcome cannot be confirmed, the id is
  fenced in that worker's memory: a later `promote` on it answers
  `write_outcome_unknown` with the recheck remedy, while a status write is still
  allowed. The marker is worker-local and lasts until the process restarts or a
  successful `recheck` clears it.
