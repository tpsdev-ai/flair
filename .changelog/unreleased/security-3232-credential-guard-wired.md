- **The CLI checks where the admin credential would go before sending it, for the requests listed here** (#3232).
  The check covers each request built on the CLI's shared request path that would send a Basic or
  Bearer credential (`--admin-pass`, `--admin-pass-file`, `FLAIR_TOKEN`, `FLAIR_ADMIN_PASS`,
  `HDB_ADMIN_PASSWORD`, `~/.flair/admin-pass`): the requests of commands built on it,
  `flair status`'s detail read, `flair bootstrap`, and the credential check `flair init` and
  `flair doctor --fix` run before writing a launchd pass file. It also covers requests that some
  commands send directly, which now go through that path's helper: the admin reads of
  `flair status deep --bootstrap` and `flair keys prune`; the requests `flair backup`,
  `flair export`, `flair import` and `flair restore` send directly with the admin password; and the
  Harper operations API requests `flair federation sync`, `watch`, `pair`, `token`, `instance list`
  and `instance prune` send with it. For a local destination, each command checks the instance once
  from the OS listener table, then repeats a listener read before each request the check covers; a
  remote destination is decided from the URLs of its HTTP and ops endpoints and the credential's
  source, with no OS reads.

  When the check refuses, the refused Basic or Bearer header is not sent. Except in the cases
  listed next, a credential from the environment or `~/.flair/admin-pass` is then replaced by an
  agent key's Ed25519 signature (the pinned agent's key, else the keys in `~/.flair/keys` that
  load, tried in name order), after a warning that names the refusal, and the request is sent
  signed. When its admin password is refused, `flair status deep --bootstrap` signs a bootstrap
  request only with the key whose signed `/HealthDetail` read got a 2xx answer (else the pinned
  agent's), and only for that agent's own bootstrap. The credential is not replaced when no agent
  key loads, when nothing this CLI can see listens on the HTTP port, when the request goes to the
  Harper operations API (for example `flair keys prune`'s read of the Instance rows), when
  `flair backup`, `flair export`,
  `flair import` or `flair restore` sends it (signed, a backup or export would hold only the
  signing agent's records and still report success, and an import or restore would write as that
  agent), when `flair status deep --bootstrap` has no such key for a bootstrap request, or when
  the command resolved the password itself and passes it to the shared request path as an
  explicit password (for example
  `flair idp test`, `flair rem restore --apply` and the launchd credential check). A password given
  with `--admin-pass` or `--admin-pass-file` is never replaced. When there is no replacement, or
  the instance rejects the signature of every key tried, the refusal, which names the actor, its
  state and the remedy, is the command's error. When every signed request sent fails to connect,
  that connect failure is the error instead, so a command that tries the alternate configured port
  after a connect failure still does; the alternate port is checked as its own instance.

  What a command does with a refusal: `flair backup`, `flair export`, `flair import` and
  `flair restore` print it and exit 1 at the first refusal, and try no other endpoint. `flair status`
  does not stop on a refused detail read: when no signed request replaced it, status shows its
  limited view and exits 0. When its admin password (`FLAIR_ADMIN_PASS` or `HDB_ADMIN_PASSWORD`)
  is refused and a signed request replaces it, `flair status deep --bootstrap` measures only the
  signing agent's own bootstrap. Its table view says so once, before the table; it reports
  each other agent as "not measured: needs admin credentials (signed as <agent>)" and sends no
  request for that agent. A password the check permits is still sent as Basic. When the detail
  read is refused and no agent key can sign it, it measures nothing and exits 0. It exits 1
  when the signing agent's own bootstrap request is refused and nothing replaces it, as when the
  instance rejects the signature. `flair federation watch` logs a refusal and continues with its
  next cycle. The launchd credential check writes no pass file when it is refused, and refuses an
  ops bind recorded for the instance that is not a port or host:port.

  A credentialed request on the shared request path or through its helper, and the signed request
  that replaces a refused credential, never follow a redirect. A redirected write that does not
  refuse redirects itself fails with an unknown outcome, which the CLI reports with exit 3 when the
  command lets that error reach it. A request that refuses redirects (a write to the alternate
  configured port, `flair rem restore --apply` to the instance `FLAIR_URL` names, and the signed
  request that replaces a refused credential) fails with an error that names the redirect's status.
  Each command handles that error as it handles its other request errors: `flair status deep
  --bootstrap`, for one, records it for that agent and can still exit 0. When a password given with
  `--admin-pass` or `--admin-pass-file` goes to a destination that is not a loopback address, one
  stderr line names that destination's origin.

  The local instance-pair check that `flair doctor`, `flair memory hygiene`, `flair agent remove`,
  `flair mcp grant` and `flair reembed` run now reads the ops port's listener from the OS listener
  table, and requires one process there with a Harper command line, before it sends the admin
  password to that port; a listener that fails this receives no request.

  Not every credentialed request goes through the check yet. Requests that some commands send
  directly (not through the shared request path or its helper) to a loopback host on a port they
  select are not checked yet; that class is deferred to slice 1b-2 of #3232. It includes Harper
  operations API requests of `flair grant`, `flair idp`,
  `flair agent`, `flair principal`, `flair rem`, `flair reembed`, `flair integrity` and
  `flair doctor`. Requests that carry a Fabric cluster credential, `flair init --target`'s
  provisioning among them, are deferred to slice 1c. Requests that send only a credential given on
  that command (`flair mcp enable`, including the secrets it pushes, and `flair principal unlink`)
  are not checked either. This release changes nothing about whether those requests follow a
  redirect. A CI check now fails the build when it finds in the CLI's TypeScript source,
  outside the shared request path and its helper, a send in one of the forms it recognises (a call
  to `fetch`, a fetch-like function or `sendJsonRequest` whose headers carry an Authorization value
  in a form the check follows, or an Authorization header built in one of those forms that no such
  call in the same file uses) with no reviewed allowlist entry naming why.

  > **Heads-up:** on macOS an instance whose HTTP or ops listener is bound to a wildcard
  > (`0.0.0.0`, `::`, a bare port), such as one widened so other hosts can reach it, is refused
  > for admin-password requests; this release has no override for it. Bind the listener to
  > 127.0.0.1 (for ops, `flair init --ops-bind 127.0.0.1`, then `flair restart` so the running
  > instance picks up the bind), or give the CLI an agent key for requests an agent signature may
  > make.
