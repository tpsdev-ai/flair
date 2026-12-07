- **The package root exports Flair's admin and deactivation rules, plus an `admin.principal()` verdict for co-hosted components** ([#3237](https://github.com/tpsdev-ai/flair/pull/3237)).
  `agentIsAdmin(agentId, row)` and `isPrincipalDeactivated(row)` are re-exports of the implementations Flair's auth path uses.
  `new Flair(server).admin.principal(id)` reads the Agent through Flair and returns `{ exists, admin, active }`.
  A read result now resolves only as an Agent row for the requested ID or as absent (a 404, `null`, `undefined`, or an error object whose status is 404); any other result rejects, including an error object with any other status.
