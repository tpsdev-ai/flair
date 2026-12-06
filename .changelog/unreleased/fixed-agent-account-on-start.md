- **Every server start now attempts to provision the least-privilege agent account and its role.**
  A failure prints a `[flair-agent-role]` line (never the generated password) and the
  server keeps serving. `flair doctor` adds an Agent account check, which fails with a
  remedy when the account is missing, inactive or without its role, or the role's grants
  differ from the release's. The role now lets an agent delete its own presence row.
