- **A skill update or delete refused with 409 because another write changed only the live version's owner, hash or token leaves that version live.** ([#3569](https://github.com/tpsdev-ai/flair/issues/3569))
  A skill write closes the live version and checks the close after its commit. When either is refused with `409 stored_row_changed` because another write changed only the version's owner, content hash or incarnation token, the version stays live with that change. When another write opens the version again, the update repeats the close: it can succeed, or answer 409 when another change prevents the close or the retries run out.

  > **Heads-up:** when the undo cannot be confirmed, for example because another write
  > changed the new version too, the update answers `500 skill_update_compensation_failed`.
  > Either version, both or neither can then be live: read both before you try again.
