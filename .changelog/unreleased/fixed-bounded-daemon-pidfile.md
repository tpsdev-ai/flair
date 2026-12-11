- **Daemon identity reads of `hdb.pid` no longer block or accept
  non-decimal text.** The sidecar publisher and the CLI's shared daemon-state
  evidence (used by `flair start`, `flair stop`, `flair upgrade` and the HTTP
  listener owner row of `flair doctor`) open `hdb.pid` without blocking and
  accept only a regular file of at most 32 bytes that holds a decimal pid from
  1 to 2147483647. A FIFO, directory or device at that path, a larger file, or
  text such as `0x1092` counts as an unreadable pidfile, and the publisher
  keeps the previous record.
