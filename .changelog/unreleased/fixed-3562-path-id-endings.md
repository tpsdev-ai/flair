- **A path such as `/Memory/plain.json` now names the row `plain.json`, no longer the row `plain`.** ([#3562](https://github.com/tpsdev-ai/flair/issues/3562))
  Before, a REST path under a table was cut at the id's first dot when the text after it was `json`, `csv`, `cbor`, `msgpack` or a column name: `DELETE /Memory/plain.json` deleted `plain`. The path is now the whole id on each table served over REST, so `.json` no longer selects a format; use the `Accept` header.

  `GET /<table>/<id>.<column>` no longer answers with one column; use `?select(<column>)`. The exceptions are `Memory`, `MemoryHostSource`, `InstructionVersion` and `AgentKeyRegistration`, where a column after the dot is answered as before.
