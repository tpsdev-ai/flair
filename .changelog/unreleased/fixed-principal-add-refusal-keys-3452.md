- **After a confirmed skipped insert, `flair principal add` names newly created key files if the home check blocks the update or the write-back fails.** (#3452)
  An ambiguous insert reply stops the command. Neither write follows redirects.
  When creating a pair, the command refuses to overwrite an existing public key file.

  > **Heads-up:** A later run can reuse the private key. Keep both files unless
  > key operations have stopped, both files match the reported fingerprint,
  > and no instance uses the key or has a registration pending.
