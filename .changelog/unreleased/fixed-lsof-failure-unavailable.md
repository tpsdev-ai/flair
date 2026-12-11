- **A failing `lsof` is reported as unavailable, not as "no listener".** Both
  listener-table readers count an `lsof` exit of 1 as "nothing is listening"
  only when `lsof` printed nothing at all on either stream. Any other failure is
  reported as unavailable, quoting the first non-blank line `lsof` printed on
  stderr, escaped for the terminal and cut to 200 characters.
