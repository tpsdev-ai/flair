- **A shared check now decides whether a CLI request may carry the admin credential to an instance; no command uses it yet** (#3232).
  For a local instance, it confirms from the OS listener table, without sending anything, that
  one process with a Harper command line listens on both the HTTP and ops ports, on the address
  the request connects to or on the wildcard of that address's family. For a remote instance, it
  requires the credential to come from `--admin-pass` or `--admin-pass-file` on that command,
  https, and one host for both endpoints.
