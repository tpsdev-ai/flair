- **Flair disables Harper’s thread debugger by default in new local launch configurations and the launchd launcher.** ([#3340](https://github.com/tpsdev-ai/flair/pull/3340), [#3344](https://github.com/tpsdev-ai/flair/pull/3344), [#3401](https://github.com/tpsdev-ai/flair/pull/3401))
  When `flair doctor --fix` edits the saved setting, the file keeps its permission bits and line endings. A link to the file is followed, and a file that belongs to another user is left alone.

  > **Heads-up:** `flair doctor` flags saved `threads.debug: true` settings. `--fix` can disable the debugger in supported configurations. A restart applies the saved change unless launch settings override it.
