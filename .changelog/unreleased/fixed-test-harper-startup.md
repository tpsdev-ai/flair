- **The local Harper test launcher checks HTTP listener ownership and waits for Flair’s schema and routes.** ([#3325](https://github.com/tpsdev-ai/flair/pull/3325), [#3404](https://github.com/tpsdev-ai/flair/pull/3404))
  It retries detected port collisions with fresh ports while attempts remain. Test shutdown limits the wait for log archiving.
