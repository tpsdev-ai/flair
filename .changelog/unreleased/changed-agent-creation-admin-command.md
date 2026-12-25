- **`flair agent add` and `flair principal add` create through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  Both commands use the operations API for preflight and `POST /AgentAdminMutation`
  for preparation and creation. An eligible existing principal keeps its key,
  creation time and home during write-back.

  An untyped 404 or 405, or a 400 with `invalid_agent_command`, during preparation
  prompts a server upgrade before a new key or Agent mutation.

  > **Heads-up:** upgrade the server before the CLI. Flair 0.64.0 and earlier do not
  > serve `POST /AgentAdminMutation`. Against such a server these commands stop, ask
  > for the upgrade and change no Agent row: `flair agent add`, `agent remove`,
  > `agent rotate-key`, `principal add`, `principal enable`, `principal promote`,
  > `mcp grant`, `mcp revoke`, `mcp enable` for a principal that does not exist yet,
  > and `init` and `import` when they register an agent. `principal disable` still
  > works there.
  >
  > For a remote server, `flair agent add` needs the served HTTPS origin without a
  > path in `--target` or `FLAIR_TARGET`, and the password in `--admin-pass-file` or
  > `--admin-pass`. `--ops-target` or `FLAIR_OPS_TARGET` must use HTTPS on the same
  > host and is refused without a target. For a local server, `agent add` and
  > `principal add` have the same limits as a local target in the
  > `flair init --target` entry.
