- **`flair principal add` names the key files it has just created when the principal's creation is refused, not sent or not confirmed.** ([#3452](https://github.com/tpsdev-ai/flair/issues/3452))
  It says when it reused a key that was already there. The creation request follows no redirect.
  When creating a pair, the command refuses to overwrite an existing public key file.

  > **Heads-up:** A later run can reuse the private key. Keep both files unless
  > key operations have stopped, both files match the reported fingerprint,
  > and no instance uses the key or has a registration pending.
