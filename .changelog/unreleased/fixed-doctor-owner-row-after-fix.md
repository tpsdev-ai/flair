- **`flair doctor --fix` reports the HTTP listener owner from the holder after doctor's last holder-changing fix step.**
  When a `--fix` step restarts or replaces the process serving the probed HTTP
  port, doctor reads the listener owner again afterwards and prints and counts
  only that reading.
