- **A skill update or delete whose live version changes before it commits runs again on the changed version, or answers 409 and stores nothing.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  This applies to `PUT`, `POST` and `DELETE /Memory` and to `POST /FeedMemories`. There are at most three runs, and only for the same version. A new version that names no `visibility` gets the one that the closed version has at the commit. When another write takes the id of the new version, the answer is 409 and that row stays. A `POST /FeedMemories` with `supersedes` is no longer refused with 403 because the version it closes has a promotion verdict. A `POST` of the reserved `skill:using-flair` id checks promotion fields against its stored row, also when the body names the id.

  > **Heads-up:** a skill write can answer 409 `stored_row_changed`, or a 409 whose code
  > starts with `skill_`, in more cases than before. Read the live version, then send the
  > write again if it is still wanted.
