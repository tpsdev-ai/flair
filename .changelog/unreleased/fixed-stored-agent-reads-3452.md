- **`flair principal promote` and `flair agent rotate-key` refuse an id that has no Agent row.** ([#3472](https://github.com/tpsdev-ai/flair/pull/3472))
  The server answers 404 `agent_not_found`. `promote` changes nothing, and `rotate-key`
  stops before it generates a key.
