- **Presence accepts a `waiting` activity.** `flair presence set --activity waiting` and the stdio MCP `presence_set` tool report a pending wait with the task in `currentTask`; the row decays to idle like any activity, keeping `lastActivity`.

  Refs #3390.
