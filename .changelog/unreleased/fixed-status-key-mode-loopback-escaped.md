- **On POSIX, `flair status` checks local key permissions across loopback addresses and localhost names.** ([#3410](https://github.com/tpsdev-ai/flair/pull/3410))
  This includes IPv4-mapped loopback addresses. `flair status` and `flair doctor` escape unsafe characters in terminal warnings about key file permissions.
