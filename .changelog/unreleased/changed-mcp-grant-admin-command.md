- **`flair mcp grant` creates its machine client through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489)) Its rollback is bound to the version that command returned.

  > **Heads-up:** upgrade the server first (see the `flair agent add` entry). On an
  > older server the grant refuses and writes no key file.
