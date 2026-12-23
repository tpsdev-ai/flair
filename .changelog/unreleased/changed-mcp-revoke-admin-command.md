- **`flair mcp revoke` removes its machine client through the server's administrator command.** It prepares the removal, then sends one version-bound `remove` carrying the stored public key when one is readable, and cleans up the local key files and manifest entry only after the server confirms the deletion.

  > **Heads-up:** upgrade the server first. On an older server the revoke
  > refuses with the upgrade sentence; the client stays active there, and
  > deleting its key files only removes this copy.
