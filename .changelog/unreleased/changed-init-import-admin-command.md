- **Local init, init on a running remote instance, and import use the administrator command for Agent creation.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Init requests bootstrap. Use `flair agent add` to add an agent to an instance
  that already has one. Import keeps the creation mode returned by the server.
  Preparation precedes new agent keys.
  Earlier setup and key files may remain after a refusal. Local init with an
  agent ID and `--skip-start` defers key generation and registration.
  Local init, init on a running remote instance, and import can be run again
  after their Agent was created. They continue when the stored kind may act and
  the stored public key is exactly the unpadded base64url form of the key
  derived from the selected private key. Init needs a raw 32-byte seed file for
  this. Import uses a private key already on disk in place of the exported one.
  Fabric provisioning keeps its existing creation path.
