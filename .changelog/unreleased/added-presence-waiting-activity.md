- **Presence accepts a `waiting` activity.** `flair presence set --activity waiting` and the stdio MCP `presence_set` tool report a pending wait; a supplied task is stored in `currentTask`. The roster reports a stale `waiting` as idle, while the stored row keeps its activity.

  Refs #3390.
