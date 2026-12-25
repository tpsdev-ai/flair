- **`flair agent show`, `principal show` and `soul get` report an id without a row in one line, not with a stack trace.** ([#3568](https://github.com/tpsdev-ai/flair/issues/3568))
  They exit 1 as before, and `--json` prints `null`. Any other HTTP error answer to these three commands, such as a `401`, is one line too, with the status and, if there is one, the reason.

  > **Heads-up:** a successful answer without an `id` now counts as an id without a row, and the command exits 1. An empty id, for example, reads the table's list.
