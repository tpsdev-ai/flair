- **`flair principal enable`, `disable` and `recheck` refuse hostnames `http` and `https` (with or without a trailing dot) and targets with a second `://`.** ([#3511](https://github.com/tpsdev-ai/flair/issues/3511))
  The commands exit 1 for these targets before sending an admin request.
