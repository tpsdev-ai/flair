- **A failing `lsof` is reported as unavailable, not as "no listener".** Both
  listener-table readers count an `lsof` exit of 1 as "nothing is listening"
  only when `lsof` printed nothing on either stream. Any other failure is
  reported as unavailable, quoting the first line `lsof` printed on stderr.
