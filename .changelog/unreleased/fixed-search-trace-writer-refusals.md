- **The search trace checks file types, owners and permissions.** The writer
  requires a real directory with mode `0700` and regular files with mode
  `0600` for the key and outputs. The process user must own them.
  Only outputs require a single link.
