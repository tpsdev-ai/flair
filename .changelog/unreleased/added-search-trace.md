- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker, Flair can record non-admin agents' searches
  with query text. Ordinary search records contain IDs and filters. Separate files hold
  query text truncated at the embedding input limit. Removing the marker
  disables new records without a restart.

  The writer refuses a link or alias it finds at a path it checks: the switch
  file and the `search-trace` directory must not be links, the directory must
  be owned by the process user with no group or other permission bits, and
  output files and the key open without following a link and must be owned by
  the process user with no group or other bits. Output files carry exactly one
  link; the key is exactly 32 bytes. A refusal stops tracing in that worker,
  names the path and the rule on stderr, and creates nothing. Real I/O errors
  keep the error marker.

  The trace trusts the process user for everything else: a concurrent change
  by the same user, and a hard link made after the last write, are outside what
  it guards. Use local filesystems only; do not enable it on a network mount.
  The data directory must not be writable by group or others. Excluding
  `search-trace/` from host backup and sync tools before a capture window is
  the operator's step. Removing the switch file stops new records; it does not
  remove files already written or copied. Never delete a link target; a
  refusal names the resolved path.

  > **Heads-up:** Several plaintext query files can remain under
  > `<dataDir>/search-trace/` after the marker is removed.
