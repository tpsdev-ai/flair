- **The package root exports Flair's admin and deactivation rules, plus an `admin.principal()` verdict for co-hosted components** (#3236).
  `agentIsAdmin(agentId, row)` and `isPrincipalDeactivated(row)` are re-exports of the implementations Flair's auth path uses.
  `new Flair(server).admin.principal(id)` reads the Agent through Flair and returns `{ exists, admin, active }`.
  A read result that is not an Agent row for the requested ID now rejects; an error object other than a 404 rejects too. A 404, `null` or `undefined` read is absent.
