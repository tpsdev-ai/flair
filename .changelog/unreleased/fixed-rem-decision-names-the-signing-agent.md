- **With the candidate owner's key in `~/.flair/keys` as the only credential and no `FLAIR_AGENT_ID`, `flair rem reject` defaults to that agent as reviewer.** ([#3667](https://github.com/tpsdev-ai/flair/issues/3667))
  `flair rem promote --to soul` picks its default reviewer the same way. v0.64.0 defaulted to `admin` in both.
