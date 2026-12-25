- **When `flair init` retries storing its `using-flair` skill, the reads before each retry count against the same time limit.** ([#3094](https://github.com/tpsdev-ai/flair/pull/3094))
  On retry after `memory_provider_timeout`, it skips rewriting an already current `using-flair` skill.
