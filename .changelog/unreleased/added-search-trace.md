- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker, Flair can record non-admin agents' searches
  with query text. Trace lines contain IDs and filters. A separate file holds
  the query field, truncated at the embedding input limit. Removing the marker
  disables new records without a restart.
