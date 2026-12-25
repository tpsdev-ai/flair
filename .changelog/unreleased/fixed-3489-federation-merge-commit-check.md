- **When a record changes while a federation sync writes it, the sync decides again on the changed record, and the later change stands.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  This holds for Agent, Soul, Relationship, Message and Memory records. The
  receiving instance decides once more, with every check of the first decision, and
  compares `updatedAt`. When the record changed again, or was removed, the synced
  one is skipped as `merge_target_changed`, and a removed record is not created
  again by that decision.
