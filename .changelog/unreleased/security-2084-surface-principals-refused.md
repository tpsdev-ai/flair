- **Flair's principal-policy checks refuse a principal whose stored kind is `surface`** (#2084).
  When the principal policy refuses a surface principal, the REST answer is `403` with the error
  code `surface_principal_dormant`, and `/mcp` answers a request that has an id with a JSON-RPC
  `-32001` error. A stored kind other than `human`, `agent` or `surface` is refused, with the
  REST error code `principal_policy_invalid`; a record with no stored kind is treated as `agent`.
  Credential, method and scope checks that run before the policy keep their own answers. A
  surface principal's request for public metadata, such as `/Health`, is answered as an anonymous
  request. This is partial work toward #2084.

  > **Heads-up:** when the policy's own read of a principal record fails, a REST request, on a
  > public operation and on an administrator check too, gets `503` with `Retry-After: 5` and the
  > error code `principal_policy_unavailable`. On `/mcp`, when the check before dispatch cannot
  > read the token subject's credential or its mapped principal, a request that has an id gets
  > HTTP `503`, `Retry-After: 5` and JSON-RPC `-32000`. Each logs one `principal policy refused`
  > line naming the entry path and the principal (on `/mcp`, the token subject).
