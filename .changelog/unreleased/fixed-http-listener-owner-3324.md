- **Start fails when the processes listening on Flair's HTTP address do not include this instance's Harper.** After the readiness wait, the start paths read the listener table for the exact address readiness dialled and name the listening pids in the error; a refused connection with no socket on the port also fails the start. When the start path holds no pid, or the listener cannot be attributed, start prints one warning and continues. The ownership check signals no process.

  Detection is at start time, not prevention; the ops port has no start-time owner check.
