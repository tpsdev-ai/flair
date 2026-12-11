- **`flair doctor --fix` reports the HTTP listener owner from the final state.**
  When a `--fix` step restarts or replaces the process serving the probed HTTP
  port, doctor reads the listener owner again afterwards and prints and counts
  only that reading.
