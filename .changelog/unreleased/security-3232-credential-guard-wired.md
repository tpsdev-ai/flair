- **CLI requests carrying the admin credential now pass the credential destination check first** (#3232).
  The check applies to every request built on the CLI's shared request path that would send a
  Basic or Bearer credential (`--admin-pass`, `--admin-pass-file`, `FLAIR_TOKEN`,
  `FLAIR_ADMIN_PASS`, `HDB_ADMIN_PASSWORD`, `~/.flair/admin-pass`): most commands' requests,
  `flair status`'s detail read, `flair bootstrap`, and the credential check `flair init` and
  `flair doctor --fix` run before writing a launchd pass file. Each command checks the instance
  once, then repeats a per-send listener read before each credentialed request.

  When the check refuses, nothing is sent. A credential from the environment or
  `~/.flair/admin-pass` is then replaced by an agent key's Ed25519 signature when a key is
  available, after a warning that names the refusal. A password given with `--admin-pass` or
  `--admin-pass-file` is never replaced: the command exits 1 with the refusal, which names the
  listener, its state and the remedy. The launchd credential check writes no pass file when it
  is refused. The alternate configured port is checked as its own instance. A credentialed
  request never follows a redirect: a write answered with one reports an unknown outcome
  (exit 3), and `flair rem restore --target` still names the redirect it refuses.

  > **Heads-up:** on macOS an instance whose HTTP or ops listener is bound to a wildcard
  > (`0.0.0.0`, `::`, a bare port), such as one widened so other hosts can reach it, is refused
  > for admin-password requests; this release has no override for it. Bind the listener to
  > 127.0.0.1 (`flair init --ops-bind 127.0.0.1` for ops), or give the CLI an agent key for
  > requests an agent signature may make.
