- **The search trace window expires and its total has a threshold.** The switch
  expires when its age exceeds `FLAIR_SEARCH_TRACE_WINDOW_HOURS` (default 168)
  hours past its modification time; touching it re-opens the window for running
  workers. A worker is admitted when its scan reports a total below
  `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` (default 2 GiB) and the following window
  check succeeds. Admission refusal creates no key or output. Successful
  admission ends total checks. Window checks continue. A non-regular direct
  child of `search-trace` is refused.

  > **Heads-up:** By default, the switch expires when its age exceeds 168 hours
  > (touch it to extend); tracing stops for new workers at a 2 GiB total by
  > default; a refused worker resumes only after a restart.
