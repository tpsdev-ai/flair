- **Local Flair installations now run on Harper 5.4.6.** ([#3436](https://github.com/tpsdev-ai/flair/pull/3436))

  > **Heads-up:** Before a manual local upgrade, run `flair snapshot create` to capture the physical store for rollback. By default, `flair upgrade` snapshots the existing local data directory before changing Harper versions. `flair backup` is a logical export of Agent, Memory and Soul records. Reading data written under Harper 5.4.6 with an earlier Flair release has not been verified.
