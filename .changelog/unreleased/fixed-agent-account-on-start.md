- **Every server start now attempts to provision the least-privilege agent account and its role.**
  A failure prints a `[flair-agent-role]` line (never the generated password) and the
  server keeps serving. `flair doctor` adds an Agent account check: it fails with a
  remedy only when it authenticates and reads the role and user lists and finds the
  account missing, inactive or without its role, or the role's grants differ from the
  release's; when it cannot read them, it reports UNVERIFIED (no credential, an
  admin-pass file it refuses, or a refusal during the later list reads) or NOT RUN
  (the instance refused the credential on the initial probe). The role now
  lets an agent delete its own presence row.
