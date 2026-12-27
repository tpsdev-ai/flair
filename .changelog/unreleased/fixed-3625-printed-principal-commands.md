- **The `flair principal recheck` and `disable` commands that the CLI prints name the administrator and a password file.** ([#3625](https://github.com/tpsdev-ai/flair/issues/3625))
  They carry `--admin-user` and `--admin-pass-file '<path>'`: `recheck` for a local and for a remote instance, `disable` for a local one.
  22 errors about a missing password name `--admin-pass-file` too.
  When the stamp fails for good, `flair agent stamp-home` prints the error without the CLI's stack trace and exits 1.
