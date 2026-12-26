- **Memory writes refuse an id or `supersedes` reference, and deletes an id, whose text after the first dot is a column name, such as `notes.summary`.** ([#3441](https://github.com/tpsdev-ai/flair/pull/3441))
  On `Memory`, a path such as `/Memory/notes.summary` addresses the memory `notes`. An
  encoded dot, as in `notes%2Esummary`, counts as a dot.

  > **Heads-up:** a write or delete with such an id, or a write with such a `supersedes`
  > reference, is refused: choose another id. Unless an earlier check answers first, the
  > answer is HTTP 400 `memory_id_attribute_suffix`, or `memory_id_content_suffix` for an
  > id that ends in `.content`. A federation sync skips such a record.
