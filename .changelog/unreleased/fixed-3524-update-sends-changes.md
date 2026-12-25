- **A change that another client makes to a memory while `memory_update` runs is no longer undone.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  The tool, and `memory.update()` of `@tpsdev-ai/flair-client`, now send only what the caller changes. So does openclaw-flair when it closes a superseded memory. `memory_basement` and `memory_restore` of the built-in `/mcp` server now run `POST /MemoryArchive`, which takes an optional `claimedClient`. The whole memory is still sent for a skill, for an update with a host source, and by `memory.update()` to a server whose `GET /Health` does not list `memory-patch-content-safety` or does not answer 200.

  > **Heads-up:** the result of `memory.update()` names `visibility` only when it was sent
  > or the server's answer names it, and after a `PATCH` it has no `updatedAt`. Read the
  > memory again if you need them. A text that another client stored before your update
  > arrives is still replaced by yours, and so is its `metadata` when your update sends
  > `metadata`. An ordinary update in place no longer redacts a credential that was stored
  > in the summary or trigger before Flair redacted them. When the text changes while the
  > update is stored, the 409 now says to read the memory again.
  >
  > `/MemoryArchive` and the MCP tools `memory_update` (without `preserveHistory`),
  > `memory_basement` and `memory_restore` now refuse another agent's memory with
  > `forbidden: cannot modify Memory owned by another principal`. The status stays 403.
  > They also refuse a memory without an owner, which they used to change; an
  > administrator can still change it.
