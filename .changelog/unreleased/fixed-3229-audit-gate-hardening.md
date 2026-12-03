- **The audit gate refuses a bound npm-install record whose `version` is not one exact version** ([#3229](https://github.com/tpsdev-ai/flair/issues/3229)).
  An exact version is MAJOR.MINOR.PATCH with an optional prerelease or build suffix. Ranges, operators, `x`/`*`, a `v` prefix, partial versions and spaces are refused at validation, and the diagnostic names the record and the rejected value.
