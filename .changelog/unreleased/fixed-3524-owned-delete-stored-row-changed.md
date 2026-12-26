- **An agent's delete of its own credential, grant, workspace state, memory candidate or relationship answers 409 when another write keeps the row stored.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524))
  The error is `stored_row_changed`, or `owner_changed` when a check before the delete finds another owner, and the change of the other write stays.

  > **Heads-up:** after this 409 a row is still stored under the id. Read it, and
  > repeat the delete if it should go.
