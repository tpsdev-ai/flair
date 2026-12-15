- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker in the instance data directory, agent-scoped
  semantic searches append id-only trace lines and separate query-text lines
  under `search-trace/`. Off by default; removing the marker stops writing
  without a restart.
