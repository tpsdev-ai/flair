- **`flair init` limits skill seed retries and their preflight reads to the remaining write budget.** ([#3094](https://github.com/tpsdev-ai/flair/pull/3094))
  On retry after `memory_provider_timeout`, it skips rewriting an already current `using-flair` skill.
