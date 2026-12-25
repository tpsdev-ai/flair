- **On macOS and Linux, `flair mcp grant` and `flair mcp revoke` check who can write to the directory of the client manifest.** ([#3400](https://github.com/tpsdev-ai/flair/pull/3400), [#3547](https://github.com/tpsdev-ai/flair/pull/3547))
  This includes a custom `--manifest` path. The directory may be a link, such as a `~/.flair` moved to another disk.

  > **Heads-up:** the two commands now refuse a manifest directory that its group or others can
  > write to, the default `~/.flair` included. If yours is, run `chmod go-w ~/.flair` first. The
  > directory must belong to you, and every directory and link on the way to it to you or root. A
  > directory on the way that its group or others can write to needs the sticky bit, as `/tmp` has.
