- **A typed `--port` now names the instance, also when `FLAIR_TARGET` or `FLAIR_URL` is set.** ([#3672](https://github.com/tpsdev-ai/flair/issues/3672))
  Scripts that set `FLAIR_URL` or `FLAIR_TARGET` and also pass `--port` now reach the `--port` instance, for its HTTP and operations address; `--target` and `--url` still win over `--port`.
