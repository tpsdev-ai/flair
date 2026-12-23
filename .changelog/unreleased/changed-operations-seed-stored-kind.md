- **`flair agent add`, `flair import` and `flair init` verify Agent inserts through the operations API.**
  A successful result confirms the insert only if Harper lists exactly the
  requested ID as inserted, with no skips or error. For a duplicate or an
  unconfirmed success, the CLI requires exactly one stored row with that ID. Its
  `kind` must be `agent`, `human` or absent.

  > **Heads-up:** With only `--ops-target`, `flair agent add` asks for
  > `--target` when it needs to verify the stored row. The insert may already
  > have landed.