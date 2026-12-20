- **Non-admin agents using TPS-Ed25519 authentication over HTTP or WebSocket require the provisioned `flair-agent` account.** ([#3291](https://github.com/tpsdev-ai/flair/pull/3291))
  If the account check fails, Flair returns HTTP 503 `agent_account_unavailable` or refuses the WebSocket connection.
