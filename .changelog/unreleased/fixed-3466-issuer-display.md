- **`flair mcp enable`, `grant`, `revoke` and `token` reject issuers outside the canonical HTTP or HTTPS origin format.** ([#3470](https://github.com/tpsdev-ai/flair/pull/3470))
  A single trailing slash is accepted. The issuer diagnostic omits user information, paths, queries and fragments.
