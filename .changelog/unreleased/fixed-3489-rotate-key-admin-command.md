- **`flair agent rotate-key` writes the new key through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489)) The server refuses the rotation when the agent's record changed after the command read it.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On an
  > older server the command stops before it generates, backs up or stages a key.
