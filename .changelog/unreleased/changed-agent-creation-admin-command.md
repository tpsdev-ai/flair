- **`flair agent add` and `flair principal add` create through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Both commands now send one `prepare` read and then an `insertAgent` or
  `addPrincipal` command to `POST /AgentAdminMutation`, which runs the create
  under the server's creation gate and per-principal write lock. A principal
  that already exists is updated with only the fields this command sets; its
  key, creation time and home are kept.

  > **Heads-up:** an instance whose server predates these commands refuses the
  > request; upgrade it, then retry. The refusal says so and nothing is written.
