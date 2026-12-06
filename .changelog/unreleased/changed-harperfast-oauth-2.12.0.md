- **@harperfast/oauth moves to 2.12.0**
  MCP requests now resolve `request.user` through Harper's `getUser` by default (from 2.10.0), so a token for a provisioned active user is attributed to that user and a failed lookup answers 401, or 503 on a lookup timeout.
