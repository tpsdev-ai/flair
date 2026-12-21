- **`flair principal enable`, `disable`, `promote` and `recheck` address `POST /AgentAdminMutation`.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  After target selection and guard approval, each sends one command to the
  served instance. The endpoint admits only an administrator. It writes
  status and promotion changes under the per-principal Agent write lock.
  Success for those writes needs a 200 answer that acknowledges
  exactly that id with no skips and reports the requested stored field with a
  parseable timestamp. An untyped 404/405 makes `enable` and `promote` refuse
  and say to upgrade the instance if it does not serve the command. `disable`
  alone falls back once to the operations API on such an answer, without the
  lock, and says so in one warning on stderr; the fallback needs operations-API
  access with the same credential, and it exits 0 only when its update is
  acknowledged and an independent read-back shows `deactivated`.
  Only a recognized (status, code, command) refusal prints one line ending "no
  change was made"; `enable`'s recognized `401 authentication required` pair
  adds a second line naming the self-lockout remedy. A fallback warning can be
  followed by one detail line, and a remote command can print one `Notice:`
  line naming the origin its explicit credential is sent to. For `enable`,
  `disable` and `promote`, an answer that is not a success, a recognized
  refusal or an untyped 404/405 prints "outcome not confirmed" and names a
  recovery command for the instance that answered: `recheck` with `--instance`
  for a remote target and `--ops-port` for a local one. An explicit `--ops-port`
  selects the local instance under `FLAIR_URL` when `--instance` is omitted.
  A destination-guard refusal reports that the command request was not transmitted.
  `recheck` sends no write. Its answer must name the matching id and carry a
  boolean fence verdict; when the server reads the matching row it clears that
  worker's fence, and the answer reports the fence verdict, the stored status
  and the trust tier. The CLI shows missing or unknown values as `unspecified`.
  An unconfirmed `recheck` says to retry it or inspect the principal.
