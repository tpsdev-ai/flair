- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker, Flair can record non-admin agents' searches
  with query text. Ordinary search records contain IDs and filters. A separate file holds
  the query field, truncated at the embedding input limit. Removing the marker
  disables new records without a restart.

  > **Heads-up:** the query file holds plaintext search text and stays on disk
  > after the marker is removed. Both files live under `<dataDir>/search-trace/`.
