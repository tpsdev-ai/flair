- **Key rotation writes through the instance's administrator command.** `flair agent rotate-key` prepares under the server's write lock and sends one version-bound `rotateKey`. Execution refuses a version that differs at its check.

  > **Heads-up:** the instance must run a server that implements preparation for key rotation and the `rotateKey` command. Against an older server the preparation stops with an upgrade message before it generates, backs up or stages a key.
