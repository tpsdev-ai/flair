- **Every server start now ensures the least-privilege agent account and its role exist.**
  `flair doctor` adds an Agent account check, which fails with a remedy when the
  account is missing, inactive or without its role, or the role's grants differ
  from the release's. The role now lets an agent delete its own presence row.
