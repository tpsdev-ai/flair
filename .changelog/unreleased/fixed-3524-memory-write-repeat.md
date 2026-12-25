- **An ordinary memory `PUT` or `PATCH` whose memory changes before it commits runs again on the changed memory, or answers 409.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  A further run applies the request to the memory as it is then, as if it had arrived later. There are at most three runs. The request runs again only for the same memory, and a request that sends a text only while the stored text is unchanged. When it does not run again, it stores nothing.
  A `PUT` or `PATCH` that waited for another write to the same id checks the memory which that write left. A promotion verdict given meanwhile is kept, or dropped if the request changes the text. For an agent that is not an administrator, both answer 403 when the memory now belongs to another agent, and a `PATCH` answers 404 when it was deleted.
  A `POST` or `PUT` that creates a memory, a `_reindex` and the closing of a superseded memory no longer replace a row that changed before their commit. The elements of a list `PUT /Memory/` are written one after the other. A re-embed `PATCH` is not covered.

  > **Heads-up:** a memory `PUT`, `PATCH` or `POST` can answer 409 with `error` or `code`
  > `stored_row_changed`. It can also mean that the write was stored and the memory has
  > changed since: look for the memory before you send the request again, because a `POST`
  > without an id can store it twice. If another write took the id of a new memory, use
  > another id, or `PUT /Memory/<id>` for your own memory.
