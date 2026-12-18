- **Flair's newly generated local launch configurations keep Harper's thread debugger off.**
  In the local launch configurations it generates, Flair sets `threads.debug: false` in the Harper configuration and `THREADS_DEBUG=false` in the launch environment, and its direct starts drop `DEV_MODE`.

  > **Heads-up:** Flair does not change the debugger settings of an existing, already-adopted managed launchd plist (`flair init` and `flair doctor --fix` re-point only its runtime paths, and the legacy-label migration at start changes only its Label); existing installs are covered by #3343.
