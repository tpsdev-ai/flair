- **A principal whose stored kind is `surface` is refused before Flair handles its request** (#2084).
  Over HTTP it receives `403` with `{"error":"surface_principal_dormant"}` and a fixed message,
  whichever credential it presents (Ed25519 signature, Basic, Harper operation token or session);
  `/mcp` answers a JSON-RPC `-32001` error, and a WebSocket upgrade closes with `3003`. An MQTT
  `SUBSCRIBE` to a Flair resource sent after the kind change is refused with `SUBACK 0x87`. A
  stored kind other than `human`, `agent` or `surface` is refused as `principal_policy_invalid`.
  A principal with no stored record is unchanged. When the principal record cannot be read, the
  request is refused with `503`, `Retry-After: 5` and `{"error":"principal_policy_unavailable"}`
  (JSON-RPC `-32000` at `503` on `/mcp`), and the server logs one `principal policy refused` line
  naming the entry path and the principal. A surface principal's request for public metadata
  (`/Health`, the agent card, OAuth metadata) is answered exactly as an anonymous request.
  Not covered in this release: an MQTT connection over TCP (no HTTP middleware runs for it), a
  publish to a resource, a subscription admitted before the change, and OAuth token issuance.
