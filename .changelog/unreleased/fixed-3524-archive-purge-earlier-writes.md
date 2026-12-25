- **Archiving, restoring or purging a memory answers 409 when another write changes the memory between the request's last read and its commit.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  A purge that waited for another write reads the memory after that write, and deletes it.
  Recording the use of a memory does not overwrite a change by another write either.

  > **Heads-up:** after a 409 from `POST /MemoryArchive` or `POST /MemoryPurge`, read the
  > memory before you send the request again. The archive stores nothing on
  > `memory_changed`; `stored_row_changed` can also follow an archive that was stored. The
  > purge deletes nothing on `memory_purge_targets_changed`. On `memory_purge_unconfirmed`
  > the memories in `ids` are still stored and those in `removedIds` are deleted: send
  > only the `ids` again.
