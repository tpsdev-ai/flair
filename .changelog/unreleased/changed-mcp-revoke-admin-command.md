- **`flair mcp revoke` removes its machine client through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489)) It prepares the removal, then sends one version-bound `remove` carrying the client's public key when one is readable, and cleans up the local key files and manifest entry only after the server confirms the deletion, or answers that the record is absent on the instance that publishes the client's issuer.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On an
  > older server the revoke refuses; the client stays active there, and deleting its
  > key files only removes this copy. Upgrade, then run the revoke again.
