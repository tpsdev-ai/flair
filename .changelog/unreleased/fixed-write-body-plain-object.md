- **`/Agent`, `/Memory` and other tables of owned records refuse a record that is not a plain object, alone or in a list.** ([#3611](https://github.com/tpsdev-ai/flair/pull/3611))
  Except for an empty heartbeat, the answer is 400 `body_must_be_object`, for a `POST`, `PUT` or `PATCH` that the caller may make, to `/Agent` and to the tables whose field types are checked. The check sees the body as Harper has decoded it. Such a record is, for example, a string, bytes, `null` or a CBOR `Map`. `/Agent` takes a list only in a collection `PUT`, such as `PUT /Agent/`; if an element is `null` or a primitive value, such as a string or a number, Harper refuses the whole list with a 400 of its own, and nothing is stored. The field types of a `POST` or `PUT` to `/Agent` are checked when the write commits.

  > **Heads-up:** a heartbeat, `POST /Presence`, may still be empty: without a body, or
  > with one that Harper decodes as `undefined`, `null`, empty text or no bytes. One with
  > content is refused when it is sent as `text/plain` or as `application/octet-stream`;
  > send JSON with `Content-Type: application/json`. In process, the methods of `Agent`
  > refuse a row object as Harper returns it; pass `{ ...row }`.
