- **`flair agent add`, `flair import` and `flair init` verify Agent inserts through the operations API.**
  A successful result confirms the insert only if Harper lists exactly the
  requested ID as inserted, with no skips or error. For a duplicate or an
  unconfirmed success, the CLI requires exactly one stored row with that ID. Its
  `kind` must be `agent`, `human` or absent.

  > **Heads-up:** With only `--ops-target`, `flair agent add` asks for
  > `--target` when it needs to verify the stored row. The insert may already
  > have landed. If Fabric provisioning leaves Agent registration unverified or
  > unknown, including after a failed retry of a timed-out insert, `flair init`
  > exits 1 and says how to resume without provisioning again. When a resume
  > command is available, init explains a refused stored-row read and
  > identifies any proxy or listener problem to correct first. Otherwise it
  > explains why the recovery endpoints must change. Recovery uses
  > `~/.tps/secrets/flair-fabric-hdb` for a created or updated `admin`, or the
  > reused cluster administrator's own password file.
