- **`flair hook install` and `flair hook uninstall` no longer report success when they stopped before changing the settings file.**
  They stop without writing when the settings file is a link to a missing file, or when another program replaces the file each time they try. `flair hook install` also stops when Flair cannot read its own version. For the SessionStart and `--continuity` hooks, both commands then printed a check mark and exited 0. They now print the reason and exit 1. `flair upgrade` and `flair uninstall --purge` no longer count such a hook as done.

  For a link to a missing file, the message now names that file and says what to do, and `--dry-run` and `flair hook status` report it too.

  Under Bun on Linux, one replacement of a config file at the wrong moment was enough to stop a write to it. Flair now looks at the file again.
