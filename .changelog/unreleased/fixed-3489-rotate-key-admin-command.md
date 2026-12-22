- **Key rotation writes through the instance's administrator command.** `flair agent rotate-key` prepares under the server's write lock and sends one version-bound `rotateKey`. Execution refuses a version that differs at its check.

  > **Heads-up:** the instance must run a server that implements preparation for key rotation and the `rotateKey` command. If the preparation is answered with an untyped 404 or 405, or with `400 invalid_agent_command`, the command prints an upgrade message and stops before it generates, backs up or stages a key.
