- **`flair doctor` reports an unreadable `hdb.pid` and runs its remaining checks.**
  When the PID file exists but cannot be read (for example, a directory at that
  path), doctor prints a warning naming the file and the error code and skips
  the PID checks, instead of stopping with an unhandled error.
