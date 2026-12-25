- **Startup fails when another process listens on Flair's HTTP port and Flair's own process does not.** ([#3347](https://github.com/tpsdev-ai/flair/pull/3347))
  The check uses the address probed for readiness. With a known PID and a readable listener table, startup also fails if the port has no socket and a TCP probe is refused. An inconclusive owner check prints a warning and lets startup continue.

  > **Heads-up:** when the message names a process that holds the port, stop it or choose
  > another port. When it says that nothing listens there, look in `hdb.log`. Then run
  > `flair restart`.
