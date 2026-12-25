- **A memory `PATCH` that names the text or the summary, and a `POST /FeedMemories`, now run the content check that a `PUT` runs.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  The check covers both fields as the write leaves them stored. A `PATCH` that names neither keeps the stored flags. Only the server sets the result of the check, so `flair restore` does not compare `_safetyFlags`. A `PATCH` now counts `usedMemoryIds`. `GET /Health` lists `memory-patch-content-safety` in `capabilities`.

  > **Heads-up:** with `FLAIR_CONTENT_SAFETY=strict` a `PATCH` and a `POST /FeedMemories`
  > can answer 400 `content_safety_violation`. The cause can also be a stored text or
  > summary that the request does not name: the other field of the same memory, or a field
  > that a new skill version takes over.
  >
  > A `POST /FeedMemories` whose `content` holds an object, also inside a list, or a list in
  > a list, is refused with 400 `memory_field_type`.
  >
  > The server sets `updatedAt` when a `PATCH` changes a memory; an `updatedAt` in the body
  > is not stored. Federation compares `updatedAt`, so a tag or a visibility changed by
  > `PATCH` now counts as the newer change to that memory.
