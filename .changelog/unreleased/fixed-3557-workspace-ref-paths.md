- **A workspace ref such as `config.json` keeps its own row on `/WorkspaceState/<id>`.** ([#3557](https://github.com/tpsdev-ai/flair/issues/3557))
  GET, PUT, PATCH and DELETE now take the id in the path whole. Before, an id whose text after the first dot was `json`, `csv`, `cbor`, `msgpack` or a column name reached the row named before the dot.

  > **Heads-up:** `.json` or a column name after the id no longer selects a format or a column (see the `/Memory/plain.json` entry). POST and PUT answer 403 to an agent that is not an administrator for a row id with a colon, unless the id starts with `<own agent id>:`, or starts with `<own agent id>-` and the text before its first colon is not a stored agent's id. Ids without a colon are accepted as before.
