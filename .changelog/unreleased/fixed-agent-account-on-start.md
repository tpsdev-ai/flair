- **Every server start now attempts to provision the least-privilege agent account and its role.**
  A failure prints a `[flair-agent-role]` line (never the generated password) and the
  server keeps serving. `flair doctor` adds an Agent account check: it fails with a
  remedy only when it authenticates and reads the role and user lists and finds the
  role missing, duplicated or with other grants, or the user missing, inactive or
  without the role; when it cannot read them, it reports UNVERIFIED (no credential,
  or an admin-pass file it refuses) or NOT RUN (the instance refused the credential
  on the initial probe). The role now
  lets an agent delete its own presence row.
