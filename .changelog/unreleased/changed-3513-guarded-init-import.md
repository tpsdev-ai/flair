- **`flair init --target` on a running instance checks the target before it sends the administrator password, with or without `--agent-id`.** ([#3513](https://github.com/tpsdev-ai/flair/issues/3513))
  A remote target must use HTTPS for both endpoints, on one hostname. For a local
  target, the process listening on both ports must be identified as Harper. A
  Docker published port or an `ssh -L` tunnel can prevent that. Run the command
  where Harper runs. A local target is also refused while `HTTP_PROXY`,
  `HTTPS_PROXY` or `ALL_PROXY` is set, whatever `NO_PROXY` says.
  Local init applies the same check to its `using-flair` skill requests and its
  audit-log read. Fabric provisioning keeps its existing requests.
  `flair import` refuses a malformed `--url`, `--ops-target` or
  `FLAIR_OPS_TARGET`, and an empty `--url` or `--ops-target`, before it prepares
  a key, and says which form to use.
