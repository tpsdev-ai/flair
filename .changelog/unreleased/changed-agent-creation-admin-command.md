- **`flair agent add` and `flair principal add` create through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Both commands use the operations API for preflight and `POST /AgentAdminMutation`
  for preparation and creation. An eligible existing principal keeps its key,
  creation time and home during write-back.

  A Docker published port or an `ssh -L` tunnel can prevent local listener
  verification. Run the command where Harper runs.

  For remote `agent add`, supply the served HTTPS origin without a path prefix via `--target` or
  `FLAIR_TARGET` and explicit credentials with `--admin-pass-file` or `--admin-pass`.
  An operations override (`--ops-target` or `FLAIR_OPS_TARGET`) must use HTTPS on
  the same host. An override alone now fails before lookup.

  An untyped 404 or 405, or a 400 with `invalid_agent_command`, during preparation
  prompts a server upgrade before a new key or Agent mutation.
