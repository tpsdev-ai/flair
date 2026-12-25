- **An administrator's `DELETE` under `/Agent` that names no single agent is refused with 400 and removes nothing.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  `DELETE /Agent/<id>` and key registration now take the lock described in the
  entry on changes to one agent's record. The DELETE answers a success only when
  no record with that id is stored afterwards. Registration reads the registered
  key back while it holds the lock.

  > **Heads-up:** `DELETE /Agent/`, a DELETE with a query instead of an id
  > (`/Agent?runtime=x`) and one with a trailing slash (`/Agent/<text>/`) answer an
  > administrator with `400 agent_delete_requires_id`: name the agent in the path.
  > `POST /AgentKeyRegister` registers nothing and answers `503 write_outcome_unknown`
  > while the outcome of an earlier write to that agent is not known (the entry on
  > changes to one agent's record says what to do), and `409 registration_conflict`
  > when it held the lock for more than 1.5 seconds before its commit.
