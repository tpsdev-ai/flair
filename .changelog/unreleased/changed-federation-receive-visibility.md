- **Federation preserves valid visibility when creating a Memory record.** ([#3315](https://github.com/tpsdev-ai/flair/pull/3315))
  Missing or null visibility defaults to `shared` for permanent and persistent records and `private` otherwise. Flair skips records with invalid visibility or a merge result that would make an ephemeral record shared.
