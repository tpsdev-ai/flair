- **`memory_store` answers `similarTo` instead of `deduplicated` and `matchedId`.** ([#3475](https://github.com/tpsdev-ai/flair/issues/3475))
  A successful answer states `written: true`. Similarity never suppresses a write.

  > **Heads-up:** a client that reads `deduplicated` or `matchedId` from this tool's
  > answer now reads `similarTo`: the id of the similar memory, present only when the
  > server reported a match. The REST response is unchanged.
