- **`flair principal enable`, `disable`, `promote` and `recheck` address `POST /AgentAdminMutation`.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Each command sends one command to the served instance and is admitted only if
  that endpoint's administrator policy admits it. `status` and `promote` write
  the row under its per-principal Agent write lock; success needs a 200 answer
  that acknowledges exactly that id with no skips and reports the requested
  stored field. An untyped 404/405 makes `enable` and `promote` refuse and name
  the upgrade. `disable` alone falls back once to the operations API on such an
  answer, without the lock, and says so in one warning on stderr; it exits 0
  only when that update is acknowledged and an independent read-back shows
  `deactivated`.
  A refusal the server proves wrote nothing prints one line ending "no change
  was made". Two answers add a second line: `enable`'s recognized
  `401 authentication required` pair names the self-lockout remedy, and a
  fallback warning prints at most one detail line. Any other refusal, and an
  unknown outcome, print "outcome not confirmed" and name a recovery command for
  the instance that answered — `recheck` with `--instance` for a remote target
  and `--ops-port` for a local one.
  `recheck` sends no write; when it reads the matching row it clears this
  worker's fence, and its answer reports the fence verdict, the stored status
  and the recognized stored trust tier.
