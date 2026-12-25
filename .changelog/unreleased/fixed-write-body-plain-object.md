- **`/Agent`, `/Memory` and other tables of owned records refuse a record that is not a plain object, alone or in a list.** ([#3611](https://github.com/tpsdev-ai/flair/pull/3611))
  The answer is 400 `body_must_be_object`. This holds for a `POST`, `PUT` or `PATCH` that the caller may make, to `/Agent` and to the tables whose field types are checked. Such a record is, for example, a string, bytes, `null` or a CBOR `Map`. A request with neither a body nor a `Content-Length` is refused too. `/Agent` takes a list only as `PUT /Agent/` and writes its records one by one; if an element is `null`, a string, a number or a boolean, Harper refuses the whole list with a 400 of its own, and nothing is stored. The field types of a `POST` or `PUT` to `/Agent` are checked when the write commits.

  > **Heads-up:** a heartbeat, `POST /Presence`, may still be empty or `null`. One with
  > content is refused when it is sent as `text/plain` or as `application/octet-stream`;
  > send JSON with `Content-Type: application/json`. In process, the methods of `Agent`
  > refuse a row object as Harper returns it; pass `{ ...row }`.
