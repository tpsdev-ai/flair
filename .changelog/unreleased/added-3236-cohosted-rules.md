- **The package root exports Flair's admin and deactivation rules, plus an `admin.principal()` verdict for co-hosted components** (#3236).
  `agentIsAdmin(agentId, row)` and `isPrincipalDeactivated(row)` are re-exports of the implementations Flair's auth path uses.
  `new Flair(server).admin.principal(id)` reads the Agent row through Flair and returns `{ exists, admin, active }`.
  A read result that carries an `error`, with or without a `status`, rejects instead of counting as a row.
