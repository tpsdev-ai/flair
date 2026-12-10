- **For local installs, Flair keeps Harper's thread debugger off in the configuration and environments it launches Harper with.**
  Flair sets `threads.debug: false` in the Harper configuration it writes and `THREADS_DEBUG=false` in the environments it launches Harper with, and its direct starts drop `DEV_MODE`.

  > **Heads-up:** Flair does not change the debugger settings of an existing, already-adopted managed launchd plist (`flair init` and `flair doctor --fix` re-point only its runtime paths, and the legacy-label migration at start changes only its Label); existing installs are covered by #3343.
