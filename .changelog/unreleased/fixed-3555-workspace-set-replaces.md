- **A second `flair_workspace_set` call for the same ref replaces the stored state instead of answering 409.** ([#3555](https://github.com/tpsdev-ai/flair/issues/3555))
  This holds for the hosted `/mcp` tool and for the tool in `@tpsdev-ai/flair-mcp`. `flair workspace set` works the same way. A caller that is not an administrator can still write only its own state.
  Exception in the `@tpsdev-ai/flair-mcp` tool: a ref with one dot followed by `json`, `csv`, `cbor`, `msgpack`, a column name of the table or an `Object.prototype` property name (`config.json`, `x.summary`, `config.toString`) is still only created, and a second call for it answers 409.

  > **Heads-up:** each call writes the whole row, so a field that a later call leaves
  > out is no longer stored: send every field you want to keep.
