- **Presence accepts a `waiting` activity.** `flair presence set --activity waiting` and the stdio MCP `presence_set` tool report a pending wait; a supplied nonblank task is trimmed and stored in `currentTask`. The roster shows a stale `waiting` as `idle`.

  Refs #3390.
