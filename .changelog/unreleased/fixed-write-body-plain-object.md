- **A write to `/Agent`, `/Memory` and other tables of owned records is refused unless its body is a plain object or a list of them.** ([#3611](https://github.com/tpsdev-ai/flair/pull/3611))
  The answer is 400 `body_must_be_object`. This holds for a `POST`, `PUT` or `PATCH` that the caller may make, to `/Agent` and to the tables whose field types are checked. Such a body is, for example, a string, bytes, `null` or a CBOR `Map`, also as an element of a list. A request with neither a body nor a `Content-Length` is refused too. `/Agent` takes a list only as `PUT /Agent/`. The field types of a `POST` or `PUT` to `/Agent` are checked when the write commits.

  > **Heads-up:** a heartbeat, `POST /Presence`, may still be empty or `null`. One with
  > content is refused when it is sent as `text/plain` or as `application/octet-stream`;
  > send JSON with `Content-Type: application/json`. In process, the methods of `Agent`
  > refuse a row object as Harper returns it; pass `{ ...row }`.
