- **Flair pins Harper 5.4.5 for local installs.** The pinned Harper line moves from
  5.3.6 to 5.4.5; the resource registration, access-refusal and memory-projection
  tests follow its behaviour, and no production code under `resources/` or `src/`
  changes.

  The visibility-backfill test rewrites a committed Memory row without its own
  `id` and checks that the backfill still stamps it.

  > **Heads-up:** `flair upgrade` restarts by default. After a manual installation,
  > restart a running instance with `flair restart` to load the new engine. Fabric
  > manages its runtime separately.
