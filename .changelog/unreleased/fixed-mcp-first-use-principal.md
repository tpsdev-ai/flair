- **With `FLAIR_MCP_JIT_PROVISION` on, a login's first MCP tool call writes its principal and credential together.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Both rows are stored or neither is, and the new credential's id is derived from
  the login. Parallel first calls wait for one another and share one principal; a
  call whose wait runs out answers -32000. A creation that failed or could not be
  confirmed answers -32000 instead of a -32001 refusal. A stored row under the
  derived id that does not map the login still answers -32001. Every -32000 answer
  about resolving the login carries `data: {"retryable": true}`.
