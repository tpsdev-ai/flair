- **The audit gate compares major, minor and patch versions above 2^53 without precision loss** ([#3259](https://github.com/tpsdev-ai/flair/pull/3259)).
  Until now its comparator read them as floating-point numbers, so `9007199254740993.0.0` and
  `9007199254740992.0.0` compared equal.
