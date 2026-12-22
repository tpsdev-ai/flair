- **`flair init --target` on a running instance checks the target before it sends the administrator password, with or without `--agent-id`.** ([#3513](https://github.com/tpsdev-ai/flair/issues/3513))
  It refuses plain HTTP to another host, a local port whose listener it cannot
  identify as Harper, and a local target when a proxy setting applies to it. A
  Docker published port or an `ssh -L` tunnel can prevent the listener check.
  Run the command where Harper runs.
  Local init applies the same check to its `using-flair` skill requests and its
  audit-log read. Fabric provisioning keeps its existing requests.
  `flair import` refuses a malformed `--url`, `--ops-target` or
  `FLAIR_OPS_TARGET` before it prepares a key, and says which form to use.
