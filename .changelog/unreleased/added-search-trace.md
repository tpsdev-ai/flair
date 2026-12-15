- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker, Flair can record non-admin agents' searches
  with query text. Ordinary search records contain IDs and filters. Separate files hold
  query text truncated at the embedding input limit. Removing the marker
  disables new records without a restart.

  The writer refuses a link or alias it finds at a path it checks. A symbolic
  link at the switch is refused; a regular switch with other hard links is
  accepted. The `search-trace` directory must not be a link, must be owned by
  the process user with no group or other permission bits, and is created with
  requested mode 0700, subject to umask. Output files and the key open without
  following a link and must be owned by the process user with no group or other
  bits. Output files carry exactly one link and the key is exactly 32 bytes; the
  key's link count is not checked. Ancestors of the configured data directory
  are followed. The switch is checked at session start, on record and on flush,
  including before each logical entry; refusals are reported from the writer,
  and the search path only catches them. Checks run before each non-empty flush;
  they are not writes. A refusal stops further writes by that worker and appends
  no fallback error or cap marker; a key or entries written before the refusal
  can remain. Real I/O errors keep the error marker.

  The trace trusts the process user for everything else: a concurrent change
  by the same user, and a hard link made after the last write, are outside what
  it guards. Use local filesystems only; do not enable it on a network mount.
  The data directory must not be writable by group or others. Excluding
  `search-trace/` from host backup and sync tools before a capture window is
  the operator's step. Removing the switch file stops new records; it does not
  remove files already written or copied. Never delete a link target; a
  refusal names the checked path.

  > **Heads-up:** Several plaintext query files can remain under
  > `<dataDir>/search-trace/` after the marker is removed.
