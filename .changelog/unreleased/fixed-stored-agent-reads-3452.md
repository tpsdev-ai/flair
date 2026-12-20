- **`flair principal promote` and `flair agent rotate-key` refuse missing targets and unexpected Agent lookup results.** ([#3472](https://github.com/tpsdev-ai/flair/pull/3472))
  The lookup rejects redirects, non-success responses and malformed row lists. An empty array means the target is absent. A match requires a one-row array with the requested ID.
