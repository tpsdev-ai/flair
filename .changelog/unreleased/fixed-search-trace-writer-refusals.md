- **The search trace refuses links and aliases.** The writer checks the switch
  file and the `search-trace` directory with `lstat`, and opens every output and
  the key without following a link: each must be a regular file owned by the
  process user with no group or other permission bits. Output files carry
  exactly one link and the key is exactly 32 bytes. A refusal stops tracing in
  that worker and names the path and the rule on stderr; search results are
  unchanged.
