- **Start fails when another process holds Flair's HTTP port.** After the readiness wait, the start paths read the listener table for the exact address readiness dialled and name a foreign holder. The ownership check signals no process.

  Detection is at start time, not prevention; the ops port has no start-time owner check.
