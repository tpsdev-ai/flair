- **In merge mode, `flair restore` skips a principal’s Soul and Memory rows after an Agent PUT returns HTTP 400 or 403.** ([#3474](https://github.com/tpsdev-ai/flair/pull/3474))
  The skip covers writes and verification reads with a matching `agentId`. Restore records the refusal as a failure.
