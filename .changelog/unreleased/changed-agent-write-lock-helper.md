- **A shared per-id write lock helper for Agent records is in place.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  `AgentAdminMutation.post` uses it for its `status` and `promote` writes; the
  remaining Agent writers are deferred to later slices.
