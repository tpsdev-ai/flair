- **New non-skill memories created through `POST /FeedMemories` default to private for standard, ephemeral or omitted durability.** ([#3306](https://github.com/tpsdev-ai/flair/pull/3306))
  Permanent and persistent memories default to `shared`.

  > **Heads-up:** For a shared standard feed record, specify `visibility: "shared"`.
