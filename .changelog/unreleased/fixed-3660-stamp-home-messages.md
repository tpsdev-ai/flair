- **When a refused stamp ends `flair agent stamp-home --apply`, the message names the agent and the HTTP status instead of printing the raw answer.** ([#3660](https://github.com/tpsdev-ai/flair/issues/3660))
  When available, the message includes cleaned error text or a shortened excerpt, with the sent password and Authorization value replaced. An empty answer shows the status alone. An excerpt that cannot be cleaned safely is withheld.
  When no answer arrives (a timeout, for example), or a successful one breaks off or is not JSON, it says that the outcome is not known and prints the `flair principal recheck` command to run before the next try.
  When the instance's identity cannot be read, the message is one line instead of an exception with its stack trace.
