- **`flair doctor` no longer reports a PID file as stale when it cannot check the process.**
  The stale-PID check treats only `ESRCH` (no such process) as a dead
  process. Any other error from the liveness probe, such as `EPERM` for a
  process that belongs to another user, now prints a warning with the error
  code (or `unknown error` when the error has none) and a `ps` command to
  identify the process, and `--fix` leaves `hdb.pid` in place. Before, any error was reported as a dead process and
  `--fix` removed the file.
