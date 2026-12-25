- **A write with a value of the wrong type is refused before it is processed, and the answer names the field without its value.** ([#3596](https://github.com/tpsdev-ai/flair/pull/3596))
  Harper refused such a value when the write was committed. The type that the schema declares is now also checked before the write is processed, for a `POST`, `PUT` or `PATCH` of an agent or an administrator to `/Memory`, `/Soul`, `/Relationship`, `/OrgEvent`, `/WorkspaceState`, `/Presence`, `/Integration`, `/Credential`, `/Asset`, `/MemoryGrant`, `/MemoryCandidate`, `/MemoryUsage` and `/Message`, and for a `PATCH` to `/Agent`. The answer keeps its shape: 400 with the code `ValidationError`, and the field in `detail[].path`.

  > **Heads-up:** a wrong type is now also refused in a declared field that the server drops
  > or sets itself, such as `updatedAt` or `_safetyFlags` of a memory, or `embedding` in an
  > agent's write. A wrong type that had an answer of its own, such as `invalid_visibility`,
  > now gets `ValidationError`. `null`, and a field that the table does not declare, are
  > treated as before.
  >
  > A `PATCH` with Harper's operation object, `{"__op__": "add", "value": 1}`, in a number
  > field is refused as well; send the new value.
  >
  > On Harper 5.4.x, a `multipart/form-data` body to these tables, except `/Agent`, is
  > refused with 400 `write_body_unreadable`; send JSON.
