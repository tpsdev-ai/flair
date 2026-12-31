- **`--no-engine-snapshot` now skips the pre-upgrade snapshot its help describes.** From 0.35.0 to 0.65.0 the option was accepted and the engine-change snapshot was taken anyway. Without `--snapshot` the option now skips it and prints what the upgrade gives up.

  > **Heads-up:** An upgrade with `--no-engine-snapshot` and without `--snapshot` has no automatic rollback after a known or possible engine change over existing data: `flair upgrade` refuses the rollback before it replaces the installed package.
