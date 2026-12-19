- **A `flair principal add` over an existing row removes only the key files it attempted to create.** When the
  create-only insert is skipped for exactly this principal, each refusal deletes the private and public key files
  this run created, after checking that each path still names the file it wrote, and reports whether removal
  completed. A key the run reused is left untouched; an occupied or replaced path is left in place with an
  incomplete-cleanup report, and an ambiguous insert outcome keeps the files and reports that the registration is
  uncertain. Previously the new local keypair stayed on disk, and a later run could reuse it and print a public key
  the stored row did not hold.
