- **CLI requests carrying the admin credential now pass the credential destination check first** (#3232).
  The check applies to every request built on the CLI's shared request path that would send a Basic
  or Bearer credential (`--admin-pass`, `--admin-pass-file`, `FLAIR_TOKEN`, `FLAIR_ADMIN_PASS`,
  `HDB_ADMIN_PASSWORD`, `~/.flair/admin-pass`): the requests of commands built on it,
  `flair status`'s detail read, `flair bootstrap`, and the credential check `flair init` and
  `flair doctor --fix` run before writing a launchd pass file. It also applies to the admin reads of
  `flair status deep --bootstrap` and `flair keys prune`, which now send through that path's helper.
  For a local destination, each command checks the instance once from the OS listener table, then
  repeats a listener read before each credentialed request; a remote destination is decided from its
  URL and the credential's source, with no OS reads.

  When the check refuses, the refused Basic or Bearer header is not sent. A credential from the
  environment or `~/.flair/admin-pass` is then replaced by an agent key's Ed25519 signature (the
  pinned agent's key, else a key in `~/.flair/keys` that loads), after a warning that names the
  refusal, and the request is sent signed. It is not replaced when nothing this CLI can see listens
  on the HTTP port, when the request goes to the Harper operations API (for example
  `flair keys prune`'s read of the Instance rows), or when the command resolved the password itself
  and passes it to the shared request path as an explicit password (for example `flair idp test`,
  `flair rem restore --apply` and the launchd credential check); a password given with
  `--admin-pass` or `--admin-pass-file` is never replaced. When there is no replacement, or the
  instance rejects the signature of every key tried, the refusal, which names the actor, its state
  and the remedy, is the command's error, and a command that stops on it exits 1. `flair status`
  does not stop on a refused detail read: when no signed request replaced it, status shows its
  limited view and exits 0 (`flair status deep --bootstrap` does stop on a refused bootstrap read,
  exit 1). `flair federation watch` logs a refusal and continues with its next cycle. The launchd
  credential check writes no pass file when it is refused, and refuses an ops bind recorded for the
  instance that is not a port or host:port. The alternate configured port is checked as its own
  instance.

  A credentialed request on the shared request path or through its helper, and the signed request
  that replaces a refused credential, never follow a redirect: a write that does not refuse
  redirects itself reports an unknown outcome (exit 3); one that does (a write to the alternate
  configured port, `flair rem restore --apply` to the instance `FLAIR_URL` names) exits 1 and names
  the redirect, and the signed request that replaces a refused credential fails with the redirect's
  status. When a password given with `--admin-pass` or `--admin-pass-file` goes to a destination
  that is not a loopback address, one stderr line names that destination's origin.

  Not every credentialed request goes through the check yet. Requests a command sends directly
  rather than through the shared request path (among them most Harper operations API calls,
  `flair backup`, `flair export`, `flair import`, `flair restore` and Fabric provisioning) send as
  before, and this release changes nothing about whether they follow a redirect; later slices of
  #3232 and follow-up work cover them. A CI check now fails the build when it finds a send carrying
  an Authorization header outside the shared request path and its helper that has no reviewed entry
  naming why.

  > **Heads-up:** on macOS an instance whose HTTP or ops listener is bound to a wildcard
  > (`0.0.0.0`, `::`, a bare port), such as one widened so other hosts can reach it, is refused
  > for admin-password requests; this release has no override for it. Bind the listener to
  > 127.0.0.1 (`flair init --ops-bind 127.0.0.1` for ops), or give the CLI an agent key for
  > requests an agent signature may make.
