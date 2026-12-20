- **Flair rejects non-regular or oversized `hdb.pid` files when publishing the daemon identity or checking daemon state.** ([#3381](https://github.com/tpsdev-ai/flair/pull/3381))
  These reads accept up to 32 bytes and require a decimal PID from 1 to 2147483647 after trimming whitespace. Opening a FIFO does not wait for a writer.
