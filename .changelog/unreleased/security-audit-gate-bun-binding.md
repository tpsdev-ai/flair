- **The audit gate admits a Bun exception only when its `bunCopies` statement equals the bun.lock registry rows of the advisory's package** (#3222).
  An entry naming `bun` has sources exactly `["bun"]` and states each row's key and exact
  version. The gate compares that statement with every bun.lock registry row of the package
  in both directions, and requires one stated version inside the advisory's range. It now
  reads bun.lock before matching any advisory, even when Bun reports none, and fails on a
  missing, unreadable or unsupported lockfile, a `bun.lockb` beside it, or a duplicate key in
  bun.lock or the allowlist.
