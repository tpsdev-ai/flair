- **Local init, init on a running remote instance, and import use the administrator command for Agent creation.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Init requests bootstrap. Use `flair agent add` to add an agent to an instance
  that already has one. Import keeps the creation mode returned by the server.
  Preparation precedes new agent keys.
  Earlier setup and key files may remain after a refusal. Local init with an
  agent ID and `--skip-start` defers key generation and registration.
  Import, local init and init on a running remote instance resume with the same key and an acting stored kind; a different key is refused.
  Fabric provisioning keeps its existing creation path.
