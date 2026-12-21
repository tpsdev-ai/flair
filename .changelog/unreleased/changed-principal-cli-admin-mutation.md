- **`flair principal enable`, `disable`, `promote` and `recheck` address `POST /AgentAdminMutation`.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  After target selection and guard approval, each sends one command to the
  served instance. The endpoint admits only an administrator. It writes
  status and promotion changes under the per-principal Agent write lock.
  Success for those writes needs a 200 answer that acknowledges
  exactly that id with no skips and reports the requested stored field with a
  parseable timestamp. An untyped 404/405 makes `enable` and `promote` refuse
  and say to upgrade the instance if it does not serve the command. `disable`
  alone falls back to the operations API on such an answer, without the
  lock, and prints one warning on stderr. It exits 0 only when its update is
  acknowledged and an independent read-back shows `deactivated`.
  Only a recognized (status, code, command) refusal prints "no change was
  made". A recognized `401 authentication required` on `enable` adds the
  self-lockout remedy. On `503 agent_busy`, a write reports "outcome not
  confirmed" with a recovery command for the selected instance. An explicit `--ops-port`
  selects the local instance under `FLAIR_URL` when `--instance` is omitted.
  `recheck` sends no write. Its answer must name the matching id and carry a
  boolean fence verdict; when the server reads the matching row it clears that
  worker's fence. The answer includes stored status and trust tier when present.
