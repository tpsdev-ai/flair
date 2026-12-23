- **A login's first MCP tool call writes its principal and credential together.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  A failed creation answers -32000 with `data.retryable` instead of a -32001
  refusal, parallel first calls share one principal, and the new credential's id
  is derived from the login.
