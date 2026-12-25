- **A `PATCH` of a memory that is not stored answers 404 and stores nothing.**
  Only an administrator or a trusted internal call can create the row this way, if the body names its `agentId`. When their own `PATCH` gets this 404, the built-in `memory_update` tool answers `memory not found` with status 404, and openclaw-flair reports `supersedeClosed: "not-found"` for the memory that it closes.
