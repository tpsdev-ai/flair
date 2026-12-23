- **`flair agent remove` cleans up the Memory and Soul rows left for an id whose Agent row is already gone.** It says that no Agent row exists, asks for the same confirmation, and prints that the left rows were deleted; with nothing left it refuses as before.

  > **Heads-up:** `flair mcp revoke` deletes only the Agent row. A later `flair agent remove <id>` is the command that removes the Memory and Soul rows it left, and prints the cleanup command for pointer rows.
