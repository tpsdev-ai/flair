- **A principal command refuses a server URL whose host is a scheme word.** ([#3511](https://github.com/tpsdev-ai/flair/issues/3511))
  Stacked targets such as `https://https://host:port` exit 1 with the expected `http://host:port` or `https://host:port` form before any request.
