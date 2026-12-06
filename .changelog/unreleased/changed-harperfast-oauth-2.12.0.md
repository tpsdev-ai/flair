- **@harperfast/oauth moves to 2.12.0**
  From 2.10.0, MCP requests also look up the token's subject with Harper's `getUser`: a subject Harper rejects, an inactive Harper user or a lookup error answers 401, and a lookup timeout answers 503. A subject with no Harper user is still served, and flair still attributes each tool call through its own credential mapping, not `request.user`.
