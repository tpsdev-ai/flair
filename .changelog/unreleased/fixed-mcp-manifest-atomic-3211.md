- **`flair mcp grant` and `flair mcp revoke` replace the client manifest atomically.** ([#3328](https://github.com/tpsdev-ai/flair/pull/3328))
  A partial write leaves the previous `mcp-clients.json` intact.
