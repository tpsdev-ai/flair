- **On POSIX, `flair keys prune --apply` checks the keys directory and its parents before moving files.** ([#3417](https://github.com/tpsdev-ai/flair/pull/3417))

  > **Heads-up:** the command moves nothing when the keys directory is a symlink,
  > belongs to someone else, or can be written to by its group or others. The parents
  > on the resolved path must belong to you or root and need the sticky bit if their
  > group or others can write to them. The message names the directory and the remedy,
  > such as `chmod go-w` or the real directory in `--keys-dir`.
