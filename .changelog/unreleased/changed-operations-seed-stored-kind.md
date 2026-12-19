- **`flair agent add`, `flair import` and `flair init` verify Agent inserts through the operations API.**
  A successful result confirms the insert only if Harper lists exactly the
  requested ID as inserted, with no skips or error. For a duplicate or an
  unconfirmed success, the CLI requires exactly one stored row with that ID. Its
  `kind` must be `agent`, `human` or absent.

  > **Heads-up:** With only `--ops-target`, `flair agent add` asks for
  > `--target` when it needs to verify the stored row. The insert may already
  > have landed. If Fabric provisioning leaves Agent registration unverified or
  > unknown, `flair init` exits 1. A failed retry after a timed-out insert
  > attempt counts as unknown. Init then prints a command to resume without
  > provisioning again, after saying what to correct if a check refused the
  > stored-row read, or explains which endpoints to correct. Recovery uses
  > `~/.tps/secrets/flair-fabric-hdb` for a created or updated `admin`, or the
  > reused cluster administrator's own password file.
