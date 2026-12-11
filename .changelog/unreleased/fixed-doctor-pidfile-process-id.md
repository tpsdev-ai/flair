- **`flair doctor` no longer reports an empty or `0` `hdb.pid` as a live process.**
  Both PID checks now accept only a positive process id. Any other value gets
  the "does not hold a process id" warning and the PID checks skip it, instead
  of printing a green "process is alive" row.
