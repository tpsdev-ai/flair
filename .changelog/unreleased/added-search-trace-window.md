- **The search trace window expires and its total has a threshold.** The switch
  expires when its age exceeds `FLAIR_SEARCH_TRACE_WINDOW_HOURS` (default 168)
  hours past its modification time; touching it re-opens the window for running
  workers. Before its first output a worker is admitted only below
  `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` (default 2 GiB) and while the switch is
  in its window; a non-regular direct child of `search-trace` is refused.

  > **Heads-up:** the switch expires 168 h after its modification time (touch it
  > to extend); tracing stops for new workers at a 2 GiB total by default; a
  > refused worker resumes only after a restart.
