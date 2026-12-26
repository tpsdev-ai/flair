- **`flair restore` creates the archived agents that the instance does not hold, with their public keys.** An agent that the instance holds is updated when its public key is the archived one, and is not written when it already equals the archive. ([#2703](https://github.com/tpsdev-ai/flair/issues/2703))
  - An agent that is deactivated on the instance stays deactivated.
  - An agent with another public key on the instance is not written, so it does not become an administrator either; restore names it. The archived Souls and Memories are written.
  - `role` decides who is an administrator: an archived row with `admin: true` and another role is stored as no administrator.
  - Restore prints before the first write, with `--dry-run` too, which agents it creates, updates or leaves alone because of another key, and who becomes an administrator by its role, stops being one, or becomes deactivated. It reads the archived agents first, and stops before any write when one cannot be read. It reads each agent again directly before it updates it, and leaves it alone if it has changed since.
  - A Memory that was edited, or whose use was counted, before the backup is restored: restore leaves out `writeBackWriteId`, which only the server sets, and the promotion fields when none holds a value. When restore gets to a Memory that is no skill and has a promotion verdict, the server refuses it with HTTP 403, unless, without `--replace`, the instance holds it with the same verdict ([#2664](https://github.com/tpsdev-ai/flair/issues/2664)).
  - `flair backup` writes the id of its instance into the archive (`instanceId`), and fails when that read fails.

  > **Heads-up:** creating agents needs a server of this version. On an older one, `flair restore` stops before the first write and says to upgrade; upgrade the server first, then restore.
  >
  > When `flair restore --replace` deletes a Memory with a promotion verdict, it cannot write the verdict back: afterwards at most the archive holds it. Restore an archive that holds a verdict without `--replace`. A Memory with a verdict that the instance does not hold is refused then too.
