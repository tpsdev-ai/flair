- **`POST /BootstrapMemories` takes an optional `ownMemoryFilter`, which limits which of the agent's own memories it uses, by their exact `source` value.** ([#3664](https://github.com/tpsdev-ai/flair/issues/3664))
  It narrows one response and leaves the key's read permissions unchanged; `docs/api-reference.md` has the rules.
