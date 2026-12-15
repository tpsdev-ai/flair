- **Opt-in search trace for recall evaluation.** With `FLAIR_SEARCH_TRACE=1`
  and a `search-trace.on` marker in the instance data directory, agent-scoped
  semantic searches append trace lines that carry no query text, plus a
  separate query-text file under `search-trace/`. Off by default; removing the
  marker stops writing without a restart.
