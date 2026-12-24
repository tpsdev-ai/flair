- **For the SessionStart and `--continuity` hooks, `flair hook install` and `flair hook uninstall` no longer report success when they stopped before changing the settings file.**
  They stop when the settings file is a link to a missing file, or when another program replaces the file each time they try. Outside a dry run, `flair hook install` also stops when it has a hook to write but cannot read Flair's own version. They used to print a check mark and exit 0. They now print the reason and exit 1. `flair upgrade` and `flair uninstall --purge` no longer count such a hook as done.

  For a link to a missing file, their message now names that file and says what to do, and their `--dry-run` and `flair hook status` report it too. The same goes for `flair hook install` with `--action-recall` or `--capture`: it already failed on such a link, but its `--dry-run` said it would write the hook.

  Under Bun on Linux, one replacement of a config file at the wrong moment was enough to stop a write to it. Flair now looks at the file again.
