- **The sidecar publisher and the CLI's daemon-state evidence refuse a FIFO or
  a non-decimal `hdb.pid`.** Both open `hdb.pid` without waiting for a FIFO
  writer and accept only a regular file of at most 32 bytes that holds a
  decimal pid from 1 to 2147483647. The daemon-state evidence is one of the
  inputs to `flair start`, `flair stop`, `flair upgrade` and the HTTP listener
  owner row of `flair doctor`. A FIFO, a directory or another non-regular
  file that opens at that path, a larger file, or text such as `0x1092`
  counts as an unreadable pidfile there,
  and the publisher keeps the previous record. Other `hdb.pid` reads are
  unchanged, including other reads in `flair stop` and `flair uninstall` and
  doctor's own pidfile steps.
