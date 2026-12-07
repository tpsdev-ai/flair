- **`flair init` pins Harper's authentication in the launch environment as well as
  in `HARPER_SET_CONFIG`** ([#3257](https://github.com/tpsdev-ai/flair/pull/3257)): a newly written launchd plist and the Harper processes
  init spawns carry one `AUTHENTICATION_<KEY>` variable per key of the block, and
  those processes no longer receive an inherited `AUTHENTICATION_*`, `HARPER_CONFIG`,
  `HARPER_DEFAULT_CONFIG` or `DEV_MODE` variable, in any letter case. The S0
  production-auth check requires the two copies to agree, with no other such
  variable, in both newly generated launch inputs.

  > **Heads-up:** An already-adopted plist keeps its environment entries, and the
  > environment the launchd service inherits outside the plist is not covered.
