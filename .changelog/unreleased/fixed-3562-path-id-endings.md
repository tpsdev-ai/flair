- **A path such as `/Memory/plain.json` now names the row `plain.json`, no longer the row `plain`.** ([#3562](https://github.com/tpsdev-ai/flair/issues/3562))
  Before, a REST path under a table was cut at the id's first dot when the text after it was `json`, `csv`, `cbor`, `msgpack` or a column name: `DELETE /Memory/plain.json` deleted `plain`. A POST to `/FeedMemories/plain.json` wrote `plain`.

  > **Heads-up:** `GET /<table>/<id>.json` no longer answers with the row `<id>` as JSON: choose a format with the `Accept` header. `GET /<table>/<id>.<column>` no longer answers with one column: use `?select(<column>)`, where the table answers it. Only `Memory` still reads a column after the dot.
