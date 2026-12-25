- **A write whose body is neither a plain object nor a list of plain objects is refused with 400 `body_must_be_object`.**
  This holds for a `POST`, `PUT` or `PATCH` of an agent or an administrator to the tables whose field types are checked, and for a `PATCH` to `/Agent`. Such a body is, for example, a string, bytes, `null` or a CBOR `Map`, also as an element of a list. A request with neither a body nor a `Content-Length` is refused too.

  > **Heads-up:** a heartbeat, `POST /Presence`, may still be empty or `null`. One with
  > content is refused when it is sent as `text/plain` or as `application/octet-stream`;
  > send JSON with `Content-Type: application/json`.
