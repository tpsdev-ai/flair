- **Flair says that it could not check who listens on a port when `lsof` fails, instead of reporting that nothing listens.** ([#3380](https://github.com/tpsdev-ai/flair/pull/3380))
  Only an exit code of 1 without any output means that nothing listens.
