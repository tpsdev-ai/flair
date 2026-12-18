- **Flair pins Harper 5.4.6 for local installs.** The pinned Harper line moves from
  5.3.6 to 5.4.6; the resource registration, access-refusal and memory-projection
  tests follow its behaviour, and no production code under `resources/` or `src/`
  changes.

  Harper 5.4.6 fixes index builds that run while their table takes writes, so every
  row is indexed as last written.

  Harper 5.4.6 answers a refused MCP table subscription with a JSON-RPC error and
  no longer logs the policy's refusal message. The subscription is still refused;
  an alert on that log message no longer fires.

  The visibility-backfill test rewrites a committed Memory row without its own
  `id` and checks that the backfill still stamps it.

  > **Heads-up:** `flair upgrade` restarts by default. After a manual installation,
  > restart a running instance with `flair restart` to load the new engine. Fabric
  > manages its runtime separately.
