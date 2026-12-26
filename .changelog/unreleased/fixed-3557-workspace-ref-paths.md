- **A workspace ref such as `config.json` keeps its own row on `/WorkspaceState/<id>`.** ([#3557](https://github.com/tpsdev-ai/flair/issues/3557))
  GET, PUT, PATCH and DELETE take the whole id from the path, also when the text after its first dot is `json`, `csv`, `cbor`, `msgpack` or a column name.

  > **Heads-up:** `.json` or a column name after the id selects neither a format nor a column (see the `/Memory/plain.json` entry). POST and PUT answer 403 to an agent that is not an administrator for a row id with a colon, unless the id starts with `<own agent id>:`, or starts with `<own agent id>-` and the text before its first colon is not a stored agent's id. This rule does not apply to an id without a colon.
