- **`flair mcp enable` creates a missing IdP principal through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  The identity-mapping step sends `prepare` and `insertIdpPrincipal` to
  `POST /AgentAdminMutation` on the served origin, and still writes the
  Credential mapping through the operations API. A principal that already
  exists needs no command.

  A create now passes the CLI's credential-destination check: a non-loopback
  target must use https, and a loopback target must have one Harper process
  owning both ports. It also refuses a provider name with a colon, whitespace or
  a control character, of more than 64 characters, or `mcp-oauth`, and a subject
  of more than 255 characters, with a control character, or with whitespace at
  either end.

  > **Heads-up:** Upgrade the target instance before running a newer CLI's
  > `flair mcp enable` for a principal that does not exist yet. An older server
  > answers the preparation with an untyped 404 or 405, or a 400
  > `invalid_agent_command`, and the step stops without writing the mapping.
