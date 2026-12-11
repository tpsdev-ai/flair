- **One publication rule for the daemon identity sidecar.** Every CLI writer
  now records `flair-daemon.json` through one primitive that binds the entry to
  the named pid's kernel birth time and to a fresh `hdb.pid` read taken
  immediately before the atomic rename, with owner-only (0600) file
  permissions, refusing a group- or world-writable data directory. A start's
  final publication attempt, after the health wait, is skipped once Node has
  reported that the spawned process exited.
