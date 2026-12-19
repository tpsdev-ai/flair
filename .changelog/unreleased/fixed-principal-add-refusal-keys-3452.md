- **A refused `flair principal add` keeps no keypair it created.** When the
  add ran over an existing principal row and the write-back refused, the new
  local keypair stayed on disk and the next run reused it and printed its
  public key while the stored row kept the old one. Every refusal on that path
  now removes the files this run created, and the error says so; a key the run
  reused is left untouched.
