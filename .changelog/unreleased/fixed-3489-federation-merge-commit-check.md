- **A federation merge writes a record only over the stored row it read, and decides it once more when that row changed.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  This holds for Agent, Soul, Relationship, Message and Memory records. The
  second decision runs on the row stored now, with every check of the first and
  the later `updatedAt` standing. When the row changed again, or was removed,
  the record is skipped as `merge_target_changed`, and a removed row is not
  created again by that decision. The merge takes no Agent write lock, so an
  administrator's command does not wait for it.
