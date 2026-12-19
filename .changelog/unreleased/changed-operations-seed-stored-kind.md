- **`flair agent add`, `flair import` and `flair init` verify Agent inserts through the operations API.**
  A successful result confirms the insert only if Harper lists exactly the
  requested ID as inserted, with no skips or error. For a duplicate or an
  unconfirmed success, the CLI requires exactly one stored row with that ID. Its
  `kind` must be `agent`, `human` or absent.

  > **Heads-up:** With only `--ops-target`, `flair agent add` asks for
  > `--target` when it needs to verify the stored row. The insert may already
  > have landed. If Fabric provisioning leaves Agent registration unverified or
  > unknown, including after a failed retry of a timed-out insert, `flair init`
  > exits 1. It prints a command to resume without provisioning again, or
  > explains which endpoints to correct. It names the reason a check refused
  > the stored-row read, and a proxy variable or local listener problem to fix
  > before resuming. Recovery uses `~/.tps/secrets/flair-fabric-hdb` for a
  > created or updated `admin`, or the reused cluster administrator's own
  > password file.
