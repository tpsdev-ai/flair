- **`flair mcp enable`, `grant`, `revoke` and `token` reject issuers outside the canonical HTTP or HTTPS origin format.** ([#3470](https://github.com/tpsdev-ai/flair/pull/3470))
  The issuer diagnostic omits user information, paths, queries and fragments.

  > **Heads-up:** give the issuer as an origin only, such as
  > `https://flair.example.com`. `flair mcp enable` takes it from `--issuer`, else from
  > the instance URL. The other three take it from `--issuer`, `FLAIR_MCP_ISSUER` or
  > `FLAIR_PUBLIC_URL`. With `--issuer`, `flair mcp token` also checks the one from the
  > environment, unless `--client-id`, `--token-endpoint` and `--resource` are all given.
  > A path, a query, a user name, a default port or uppercase letters are refused. One
  > trailing slash is accepted.
