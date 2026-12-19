- **A `flair principal add` that refuses over an existing row discards the keypair it created.** Previously the
  new local keypair stayed on disk, and the next run reused it and printed its
  public key while the stored row kept the old one. The command now deletes the
  files this run created before exiting and reports whether a keypair was kept;
  a key the run reused is left untouched.
