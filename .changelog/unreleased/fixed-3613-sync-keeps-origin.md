- **When a synced memory, soul, agent or relationship does not win over the stored row by `updatedAt`, the row keeps its recorded origin.** ([#3613](https://github.com/tpsdev-ai/flair/issues/3613))
  An agent with a `pending` key that was created on the receiving instance is
  still a local one after a peer has sent such a copy of it, so its key can
  still be registered there.
