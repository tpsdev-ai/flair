- **The sidecar publisher and the CLI’s daemon-state evidence reader reject non-regular or oversized `hdb.pid` files.** ([#3381](https://github.com/tpsdev-ai/flair/pull/3381))
  These reads accept up to 32 bytes and require a decimal PID from 1 to 2147483647 after trimming whitespace. Neither waits for a FIFO writer. The separate PID checks in `flair doctor` can still block on a FIFO.
