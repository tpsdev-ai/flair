- **`flair doctor` treats only a valid process id in `hdb.pid` as a PID.**
  Both PID checks accept a decimal integer from 1 to 2147483647. When the
  first check reads any other value (empty, `0`, non-numeric, negative or out
  of range), it prints the "does not hold a process id" warning, and each PID
  check skips such a value in its own read. Before, an empty or
  `0` file printed a green "process is alive" row, and a non-numeric or
  out-of-range value was reported as a dead process and removed by `--fix`.
