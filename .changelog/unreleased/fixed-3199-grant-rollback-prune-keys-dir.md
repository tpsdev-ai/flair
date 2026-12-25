- **`flair mcp grant` rollback keeps both key files when the Agent deletion is refused or unconfirmed.** ([#3417](https://github.com/tpsdev-ai/flair/pull/3417))
  The deletion is bound to the stored version that the creation returned. If the
  server answers that the Agent no longer exists, the command removes the key files
  it created and names any that it could not remove.
