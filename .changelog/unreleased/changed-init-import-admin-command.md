- **Local init, init on a running remote instance, and import use the administrator command for Agent creation.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Import keeps the creation mode returned by the server. Preparation precedes
  new agent keys. Local init with an agent ID and `--skip-start` defers key
  generation and registration.
  Local init, init on a running remote instance, and import can be run again
  after their Agent was created. They continue when the stored kind may act and
  the stored public key, in hex, base64 or base64url, is the key
  derived from the selected private key. Init needs a raw 32-byte seed file for
  this. Import uses a private key already on disk in place of the exported one.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). Local
  > init and init on a running remote instance register an agent only on an instance
  > without agents. On an instance that has other agents and not this one, the server
  > refuses with `409 bootstrap_roster_not_empty`: use `flair agent add` there.
  > Earlier setup and key files may remain after a refusal.
