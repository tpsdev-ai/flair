- **A new memory sent without `visibility` gets the default for its durability, also through `POST /FeedMemories`, `PATCH` and `POST /AgentSeed`.** ([#3306](https://github.com/tpsdev-ai/flair/pull/3306), [#3298](https://github.com/tpsdev-ai/flair/pull/3298), [#3288](https://github.com/tpsdev-ai/flair/pull/3288), [#3295](https://github.com/tpsdev-ai/flair/pull/3295))
  `permanent` and `persistent` memories are `shared`. `standard` and `ephemeral` memories, and those without a durability, are `private`. The starter memories of `POST /AgentSeed` are `persistent` when they name no durability. A `PUT` or `PATCH` of an ephemeral memory makes it `private` when neither the request nor the stored memory names a visibility. A `PATCH` that creates a memory also stores its id.

  > **Heads-up:** for a `standard` memory that other agents should read, send
  > `visibility: "shared"`.
