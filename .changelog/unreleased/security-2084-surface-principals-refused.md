- **Flair's principal-policy checks refuse a principal whose stored kind is `surface`** (#2084).
  Over REST the refusal is `403` with the error code `surface_principal_dormant`, and `/mcp`
  answers a request that has an id with a JSON-RPC `-32001` error. A stored kind other than
  `human`, `agent` or `surface` is refused as `principal_policy_invalid`; a record with no stored
  kind is treated as `agent`. When the principal policy's own read of the principal record fails,
  a REST request is refused with `503`, `Retry-After: 5` and the error code
  `principal_policy_unavailable` (JSON-RPC `-32000` on an `/mcp` request that has an id), on a
  public operation and on an administrator check too, and the server logs one
  `principal policy refused` line naming the entry path and the principal. A surface principal's
  request for public metadata, such as `/Health`, is answered as an anonymous request. This is
  partial work toward #2084.
