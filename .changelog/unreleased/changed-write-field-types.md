- **Writes to tables of owned records, such as `/Memory`, check declared field types before processing, except the primary key and `Any` or `Blob` fields.** ([#3596](https://github.com/tpsdev-ai/flair/pull/3596))
  This check runs for a `POST`, `PUT` or `PATCH` by an agent or an administrator to `/Memory`, `/Soul`, `/Relationship`, `/OrgEvent`, `/WorkspaceState`, `/Presence`, `/Integration`, `/Credential`, `/Asset`, `/MemoryGrant`, `/MemoryCandidate`, `/MemoryUsage` and `/Message`, and for a `PATCH` to `/Agent`. `POST` and `PUT /Agent`, and the tables without an owner field, keep Harper's check when the write commits. This check answers 400 with the code `ValidationError`, and the field in `detail[].path`. It does not repeat the value.

  > **Heads-up:** a wrong type is now also refused in a declared field that the server drops
  > or sets itself, such as `updatedAt` or `_safetyFlags` of a memory, or `embedding` in an
  > agent's write. A wrong type that had an answer of its own, such as `invalid_visibility`,
  > now gets `ValidationError`. This check passes over `null`, and over a field that the table
  > does not declare.
  >
  > A `PATCH` with Harper's operation object, `{"__op__": "add", "value": 1}`, in a number
  > field is refused as well; send the new value.
  >
  > On Harper 5.4.x, a `multipart/form-data` body to these tables, except `/Agent`, is
  > refused with 400 `write_body_unreadable`; send JSON.
