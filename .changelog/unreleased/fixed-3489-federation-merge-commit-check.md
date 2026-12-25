- **When a record changes while a federation sync writes it, the sync decides once more on the changed record, or leaves it as it is.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  This holds for Agent, Soul, Relationship, Message and Memory records. Until
  the record's deadline, the receiving instance decides once more, with every check of
  the first decision, and compares `updatedAt`. When the record changed again, or was
  removed, the synced one is skipped as `merge_target_changed`, and a removed record is
  not created again by that decision.
