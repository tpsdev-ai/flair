- **One publication rule for the daemon identity sidecar.** Every CLI writer
  now records `flair-daemon.json` through one primitive that binds the entry to
  the named pid's kernel birth time and to a fresh `hdb.pid` read taken
  immediately before the atomic rename, with owner-only (0600) file
  permissions, refusing a group- or world-writable data directory. The final
  attempt runs only while the spawned process is still running.
