- **The search trace window closes by itself, and its total has a threshold.**
  `FLAIR_SEARCH_TRACE_WINDOW_HOURS` (default 168) closes the window that many
  hours after the `search-trace.on` switch was created or last touched, or at
  once when the switch's time is more than five minutes ahead of the clock; an
  expired switch is treated as absent, and touching it re-opens the window for
  workers that are still running. `FLAIR_SEARCH_TRACE_MAX_TOTAL_BYTES` (default
  2 GiB) is summed over the regular files in `search-trace` before a new worker
  writes: at or over it the session refuses, writes no key and no output, and a
  non-regular child of the directory is refused. A worker that already has its
  files open keeps writing up to its per-file limit. `docs/search-trace.md`
  documents the settings, the bound and how to remove the trace.
