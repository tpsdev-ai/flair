- **The search trace refuses links and aliases.** The writer refuses a link or
  alias it finds at a path it checks. A symbolic link at the switch is refused;
  a regular switch with other hard links is accepted. The `search-trace`
  directory must not be a link, must be owned by the process user with no group
  or other permission bits. Output files and the key open without following a
  link and must be owned by the process user with no group or other bits. Output
  files carry exactly one link, the key is exactly 32 bytes, and the key's link
  count is not checked. Ancestors of the configured data directory are followed.
  A refusal stops further writes by that worker, appends no fallback error or cap
  marker, and names the checked path and the rule on stderr; a key or entries
  written before the refusal can remain. Search results are unchanged.
