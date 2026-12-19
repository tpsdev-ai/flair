- **If `flair principal add` fails after a confirmed skipped insert, it names any key files it created.**
  It stops on ambiguous insert replies and no longer follows redirects on writes.
  When creating a keypair, it refuses to overwrite an existing public key file. (#3452)

  > **Heads-up:** A later run can reuse the private key. Keep both files unless
  > all writers are idle, both files still match this run, and no instance uses the key.
