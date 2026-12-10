- **Start and doctor report when another process holds Flair's HTTP port.** After a start path's readiness wait, the command names the foreign holder and exits non-zero; `flair doctor` reports the same as a diagnose-only check. Flair signals no process.

  Detection is at start and doctor time, not prevention; the ops port has no start-time owner check.
