- **`POST /AgentAdminMutation` has a command, `restoreAgent`, that creates an agent from its archived row when the instance does not hold that id.** ([#3599](https://github.com/tpsdev-ai/flair/pull/3599))
  Only the operator may send it, with the instance's Basic administrator credential. An id that the instance holds answers 409 `agent_already_exists`, and its row stays as it is.
