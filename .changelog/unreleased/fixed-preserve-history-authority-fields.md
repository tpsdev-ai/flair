- **The stdio MCP `memory_update` tool omits promotion and write-back fields when preserving history.** ([#3431](https://github.com/tpsdev-ai/flair/pull/3431))
  This also applies to `memory.update(id, content, { preserveHistory: true })` in `@tpsdev-ai/flair-client`. New skill versions stored under a new ID do not inherit these fields.
