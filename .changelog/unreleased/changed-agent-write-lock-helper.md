- **Most changes to one agent's record now run one after another instead of at the same time.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  They take one lock for each agent: `POST /AgentAdminMutation`, which the
  `flair` commands use, `PUT`, `PATCH` and `DELETE /Agent/<id>`, the home stamp,
  key registration, and the first MCP tool call that creates a principal.
  `POST /Agent`, `POST /AgentSeed`, a `jwt-bearer` grant that creates a
  principal, the operations API and a federation sync write without it.

  > **Heads-up:** `PUT`, `PATCH` and `DELETE` of an agent can now answer
  > `503 agent_busy`, `503 agent_lock_unavailable`, `503 write_outcome_unknown`,
  > `409 stored_row_changed`, `500 stored_row_lookup_failed` or
  > `500 agent_write_not_applied`. After `503 write_outcome_unknown` the server
  > does not know whether the change was stored. Look at the agent. If its
  > record exists, run `flair principal recheck <id>` for the same instance: with
  > `--ops-port <port>` for a local one or `--instance <url>` for a remote one, and with
  > `--admin-pass-file <path>`. If there is none, restart the server
  > before you use that id again. Until the command has read the agent's record, or the
  > server restarts, changes that take this lock are refused for the agent, except an
  > administrator's `PUT`, removal or change of `status`.
