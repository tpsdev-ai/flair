- **`flair principal enable|disable|promote` write through the instance.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  They send one `POST /AgentAdminMutation` command instead of an operations-API
  update, so a server that serves the route writes the row under its
  per-principal Agent write lock. Deploy the server first. A completed untyped
  404/405 lets `disable` fall back once to a confirmed operations-API write and
  read-back, with a warning; enable and promotion refuse and name the upgrade.
  `flair principal recheck <id>` clears a server-side unknown-outcome fence
  after you read the principal's state.
