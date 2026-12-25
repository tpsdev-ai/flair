- **`flair mcp enable` creates a missing IdP principal through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  The identity-mapping step sends `prepare` and `insertIdpPrincipal` to
  `POST /AgentAdminMutation` on the served origin, and still writes the
  Credential mapping through the operations API. A principal that already
  exists needs no command.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On
  > an older server the step stops without writing the mapping when the principal
  > does not exist yet.
  > A create now passes the CLI's credential-destination check: a non-loopback
  > target must use https, and a loopback target must have one Harper process
  > owning both ports. A create also refuses an empty provider name or subject
  > and an unpaired surrogate in either, a provider name with a colon, whitespace
  > or a control character, of more than 64 characters, or `mcp-oauth`, and a
  > subject of more than 255 characters, with a control character, or with
  > whitespace at either end.
