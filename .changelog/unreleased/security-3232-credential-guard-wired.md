- **CLI requests carrying the admin credential now pass the credential destination check first** (#3232).
  The check applies to every request built on the CLI's shared request path that would send a
  Basic or Bearer credential (`--admin-pass`, `--admin-pass-file`, `FLAIR_TOKEN`,
  `FLAIR_ADMIN_PASS`, `HDB_ADMIN_PASSWORD`, `~/.flair/admin-pass`): the requests of commands
  built on it, `flair status`'s detail read, `flair bootstrap`, and the credential check `flair init` and
  `flair doctor --fix` run before writing a launchd pass file. Each command checks the instance
  once, then repeats a per-send listener read before each credentialed request.

  When the check refuses, nothing is sent. A credential from the environment or
  `~/.flair/admin-pass` that the shared request path resolved is then replaced by an agent
  key's Ed25519 signature (the pinned agent's key, else a key in `~/.flair/keys`), after a
  warning that names the refusal. It is not replaced when nothing this CLI can see listens on
  the HTTP port, or when the command resolved the password itself and passes it explicitly
  (for example `flair idp test`, `flair rem restore --apply` and the launchd credential
  check); a password given with `--admin-pass` or `--admin-pass-file` is never replaced. Without
  a replacement the command exits 1 with the refusal, which names the actor, its state and the
  remedy. The launchd credential check writes no pass file when it is refused. The alternate
  configured port is checked as its own instance. A credentialed request never follows a
  redirect: a write that does not refuse redirects itself reports an unknown outcome (exit 3);
  one that does (a write to the alternate configured port, `flair rem restore --apply` to the
  instance `FLAIR_URL` names) exits 1 and names the redirect.

  Not every credentialed request goes through the check yet. Requests a command sends directly
  rather than through the shared request path (among them most Harper operations API calls,
  `flair status deep --bootstrap` and Fabric provisioning) send as before; later slices of
  #3232 and follow-up work cover them.

  > **Heads-up:** on macOS an instance whose HTTP or ops listener is bound to a wildcard
  > (`0.0.0.0`, `::`, a bare port), such as one widened so other hosts can reach it, is refused
  > for admin-password requests; this release has no override for it. Bind the listener to
  > 127.0.0.1 (`flair init --ops-bind 127.0.0.1` for ops), or give the CLI an agent key for
  > requests an agent signature may make.
