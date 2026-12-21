- **`POST /AgentAdminMutation` writes a principal's status and trust tier under the Agent write lock.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  `flair principal enable`, `disable`, `promote` and `recheck` call it (their
  own fragment describes the CLI). Its `status` and `promote` commands write the
  row under the per-principal Agent write lock, and its `recheck` command clears
  a fenced id after itself reading the row whose `id` is the requested one.
  When the server's settlement or verification cannot confirm a write's
  outcome, the id is fenced in that worker's memory: a later `promote` on it
  answers `write_outcome_unknown` with the recheck remedy, while a status write
  is still allowed. Inspecting the principal's state first is operator
  guidance, with no enforced prerequisite. For parity with the CLI's existing status path,
  `status` accepts an otherwise eligible row regardless of its stored `kind`,
  and only `promote` applies a stored-kind refusal.

  > **Heads-up:** the marker is worker-local. Worker termination, including a
  > process restart, can discard it before it is cleared; a successful
  > `recheck` clears it, and promotion is then allowed again.
