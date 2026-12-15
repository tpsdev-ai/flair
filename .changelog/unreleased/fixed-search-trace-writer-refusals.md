- **The search trace refuses links and aliases.** The writer checks the switch
  and the `search-trace` directory with `lstat`, and opens every output and the
  key without following a link: each must be a regular file owned by the process
  user with no group or other permission bits. Output files carry exactly one
  link, the key is exactly 32 bytes, and the key's link count is not checked. A
  refusal stops further writes by that worker, appends no fallback error or cap
  marker, and names the checked path and the rule on stderr; a key or entries
  written before the refusal can remain. Search results are unchanged.
