- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker, Flair can record non-admin agents' searches
  with query text. Ordinary search records contain IDs and filters. Separate files hold
  query text truncated at the embedding input limit. Removing the marker
  disables new records without a restart.

  > **Heads-up:** Several plaintext query files can remain under
  > `<dataDir>/search-trace/` after the marker is removed.
