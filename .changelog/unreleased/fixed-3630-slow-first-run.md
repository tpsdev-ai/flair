- **On Linux, a slow first run of a scheduled driver is no longer reported as an unreachable service manager.** ([#3630](https://github.com/tpsdev-ai/flair/issues/3630))
  `flair federation sync enable` and `flair rem nightly enable` say that it did not
  complete within 12 s. A load command over 30 s is reported as not confirmed.
