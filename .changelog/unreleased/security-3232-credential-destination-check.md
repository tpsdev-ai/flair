- **A shared check now decides whether a CLI request may carry the admin credential to an instance; no command uses it yet** (#3232).
  For a local instance, it confirms from the OS listener table, without sending anything, that one
  process with a Harper command line listens on both the HTTP and ops ports, on the address the
  request connects to. On Linux a listener bound to the wildcard of that address's family
  (`0.0.0.0`, `::`) also counts; on macOS and every other platform only the exact address does.
  Flair's default binds are `127.0.0.1`, so a default `flair init` install passes this address
  rule on macOS (the guard's other checks still apply); an install whose ops bind was widened
  (`--ops-bind 0.0.0.0` or `::`) will be refused there by slice 1b's commands, with the remedy:
  bind that instance's ops listener to the exact address and restart it (a `FLAIR_OPS_BIND` in its
  environment takes precedence over the configured bind and must not be wider), then point the
  command at that address. A macOS install whose HTTP or ops bind was widened to a wildcard on
  purpose (for example an instance other hosts pair with) is refused on that leg by slice 1b's
  commands under this rule; slice 1b will add an explicit, operator-set override for such installs
  and state the residual it accepts, and this change adds no override and no option for one. For a
  remote instance, it requires the credential to come from `--admin-pass` or `--admin-pass-file`
  on that command, https, and one host for both endpoints.
