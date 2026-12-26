- **An administrator's `PATCH /Agent/<id>` with `role` alone sets or ends the administrator role of that record, and `admin` follows.** ([#3607](https://github.com/tpsdev-ai/flair/issues/3607))

  > **Heads-up:** an administrator's ordinary PATCH now answers 400
  > `agent_role_mismatch`, and stores nothing, for `admin: false` alone while the
  > stored `role` is `"admin"`, and for a `role` and an `admin` that contradict
  > each other. Send `role`: `admin` follows from it.
