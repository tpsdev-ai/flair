- **`flair agent remove` deletes the Agent row through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489)) The command prepares the removal before its prompt and again after the confirmation, then sends one version-bound `remove` under the server's write lock. A version that changed in between stops it before the first deletion.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On an
  > older server the command stops before it deletes anything.
