- **`memory_store` answers `similarTo` instead of `deduplicated` and `matchedId`.** ([#3475](https://github.com/tpsdev-ai/flair/issues/3475))
  A successful answer states `written: true`. When the server reports a match with a non-empty string id, the answer returns that id in `similarTo`. Similarity never suppresses a write. The REST response is unchanged.
