- **Memory writes and deletes refuse an id or `supersedes` reference whose text after the first dot is a column name, such as `notes.summary`.** ([#3441](https://github.com/tpsdev-ai/flair/pull/3441))
  On `Memory`, a path such as `/Memory/notes.summary` addresses the memory `notes`.

  > **Heads-up:** a write or delete of a memory with such an id or `supersedes` reference
  > gets HTTP 400 `memory_id_attribute_suffix`, or `memory_id_content_suffix` for an id that
  > ends in `.content`: choose another id. A federation sync skips such a record.
