- **`memory_store` answers `similarTo` instead of `deduplicated` and `matchedId`.** ([#3475](https://github.com/tpsdev-ai/flair/issues/3475))
  The answer states `written: true`; when the server reported a similar record it names that record's id in `similarTo`, and a similar memory never prevented the write. The REST response is unchanged.
