- **`flair principal enable`, `disable` and `promote` write through `POST /AgentAdminMutation`.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Each sends one command to the served instance, which writes the row under its
  per-principal Agent write lock, and reports success only after the answer
  confirms that id and the stored field. `enable` and `promote` refuse a server
  that serves no such route and name the upgrade. `disable` falls back once to
  the operations API on that server, without its write lock, and says so in one
  warning on stderr; it exits 0 only when an independent read-back shows
  `deactivated`.
  A refusal the server proves wrote nothing prints one line ending "no change
  was made"; every other answer, including an unknown outcome, prints "outcome
  not confirmed" and names `flair principal recheck <id>` with the same target
  flags. `flair principal recheck <id>` clears an unknown-outcome fence after
  reading the row, and sends no write.
