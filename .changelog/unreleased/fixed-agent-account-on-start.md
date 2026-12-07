- **Every server start now attempts to provision the least-privilege agent account and its role.** ([#3276](https://github.com/tpsdev-ai/flair/pull/3276))
  A failure prints a `[flair-agent-role]` line (never the generated password) and the
  server keeps serving. `flair doctor` adds an Agent account check: it fails with a
  remedy only when it authenticates and reads the role and user lists and finds the
  role missing, duplicated or with other grants, or the user missing, inactive or
  without the role; when it cannot read them, it reports UNVERIFIED or NOT RUN. The role now
  lets an agent delete its own presence row.
