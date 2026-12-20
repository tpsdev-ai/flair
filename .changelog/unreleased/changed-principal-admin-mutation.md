- **`flair principal enable|disable|promote` write through the instance.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  They send one `POST /AgentAdminMutation` command instead of an operations-API
  update, so the instance writes the row under its per-principal Agent write
  lock. Deploy the server first. An older server still disables (with a warning
  that the write skipped the lock); it cannot enable or promote. A write whose
  outcome is unknown is reported, and `flair principal recheck <id>` clears the
  resulting fence after you read the principal's state.
