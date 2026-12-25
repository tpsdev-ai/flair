- **`flair principal enable`, `disable`, `promote` and `recheck` now go through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Each sends one request to `POST /AgentAdminMutation`, which admits only an
  administrator. The server writes the status or the trust tier under the lock
  for that agent. `enable`, `disable` and `promote` report success only when the
  server names exactly that principal and the value it stored. They print "no
  change was made" only for a refusal they recognize. When you try to enable your
  own deactivated principal, `enable` says to use another administrator.
  `recheck` changes no record: it reads the principal and ends the refusals that
  follow `503 write_outcome_unknown` (see the entry on changes to one agent's
  record).

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On an
  > older server `enable` and `promote` refuse. `disable` falls back to the operations
  > API without the lock, prints a warning and exits 0 only when a read-back shows
  > `deactivated`. A local server has the same limits as a local target in the
  > `flair init --target` entry. `--ops-port` now selects the local instance also when
  > `FLAIR_URL` is set, unless you give `--instance`. When a write reports "outcome
  > not confirmed", run the `flair principal recheck` command it prints.
