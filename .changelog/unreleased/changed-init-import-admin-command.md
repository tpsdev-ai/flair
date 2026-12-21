- **`flair init` and `flair import` create the agent through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Both commands now send one `prepare` read and then an `insertAgent` command to
  `POST /AgentAdminMutation`, which runs the create under the server's creation
  gate and per-agent write lock. `flair init` asks for bootstrap, so a non-empty
  roster is refused; `flair import` takes the mode the server answers. Neither
  writes a key file before the instance has answered the `prepare` read, and the
  run reports an unconfirmed outcome with a re-check command when it cannot
  confirm the create.

  > **Heads-up:** an instance whose server predates these commands refuses the
  > request; upgrade it, then retry. The refusal says so and nothing is written.
  > With `--skip-start`, `flair init` now defers key generation with the
  > registration and says so in its summary.
