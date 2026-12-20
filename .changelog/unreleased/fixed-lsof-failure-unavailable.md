- **The listener-table readers `readTcpListenerPids` and `readTcpListenerSockets` distinguish `lsof` failures from an empty result.** ([#3380](https://github.com/tpsdev-ai/flair/pull/3380))
  Exit code 1 means no matching listener when both output streams are empty. Other failures are reported as unavailable.
