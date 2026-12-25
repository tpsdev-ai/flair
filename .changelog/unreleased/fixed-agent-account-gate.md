- **Non-admin agents using TPS-Ed25519 authentication over HTTP or WebSocket require the provisioned `flair-agent` account.** ([#3291](https://github.com/tpsdev-ai/flair/pull/3291))

  > **Heads-up:** Flair sets up this account at each start. If the account check
  > fails, these agents get HTTP 503 `agent_account_unavailable`, or their WebSocket
  > connection is refused. Run `flair restart`. If the refusals go on, read the server
  > log line marked `[flair-agent-role]`.
