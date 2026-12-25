- **`flair start` names its own error instead of a timeout, and an error after the HTTP port check no longer unloads the launchd job.** ([#3591](https://github.com/tpsdev-ai/flair/pull/3591))
  An invalid `FLAIR_SOCKET_GROUP` is such an error. Only a health wait that runs out still says that Flair failed to start within the timeout.
  Under launchd, `flair start`, `flair restart` and `flair upgrade` wait for the server and check which process holds the HTTP port. When the server does not come up by then, the job is still unloaded, and Flair starts directly only when that is confirmed. An error after this check leaves the job loaded.
  The exit codes for an invalid `FLAIR_SOCKET_GROUP` do not change. One other exit code can: when the group is valid but the job ends while Flair sets up the socket, `flair start` exits 1, where the direct start could make it 0 before.

  > **Heads-up:** when `flair start` names an invalid `FLAIR_SOCKET_GROUP`, the server is
  > up: correct the value and run `flair restart`.
