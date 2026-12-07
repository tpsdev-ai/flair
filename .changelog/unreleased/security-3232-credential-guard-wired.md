- **CLI requests using the shared credential guard require destination checks before sending administrator credentials.** ([#3235](https://github.com/tpsdev-ai/flair/pull/3235), [#3238](https://github.com/tpsdev-ai/flair/pull/3238))

  > **Heads-up:** For loopback destinations on macOS, guarded administrator requests require HTTP and ops listeners bound to the exact loopback addresses used by the guard; wildcard binds are refused.
