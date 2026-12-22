- **Key rotation writes through the instance's administrator command.** `flair agent rotate-key` prepares under the server's write lock and sends one version-bound `rotateKey`, so a rotation prepared against a row that has since changed is refused.

  > **Heads-up:** the instance must run a server that has the `rotateKey` command. Against an older server the command stops with an upgrade message before it generates, backs up or stages a key.
