- **`flair principal enable`, `disable`, `promote` and `recheck` address `POST /AgentAdminMutation`.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Each sends one command to the served instance, where the endpoint admits only
  an administrator. `status` and `promote` write the row under its
  per-principal Agent write lock; success needs a 200 answer that acknowledges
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
  for a remote target and `--ops-port` for a local one. An explicit `--ops-port` selects the local instance even when
  `FLAIR_URL` is set. A destination-guard refusal reports that the command
  request was not transmitted.
  `recheck` sends no write. Its answer must name the matching id and carry a
  boolean fence verdict; when the server reads the matching row it clears that
  worker's fence, and the answer reports the fence verdict, the stored status
  and the recognized stored trust tier. An unconfirmed `recheck` says to retry
  it or inspect the principal.
