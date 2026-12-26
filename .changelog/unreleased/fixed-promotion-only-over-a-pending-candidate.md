- **`POST /PromoteMemoryCandidate` stores its memory and its decision together, only over the pending candidate that it read.** ([#3639](https://github.com/tpsdev-ai/flair/issues/3639))
  Otherwise it stores nothing: a `409` `candidate_not_pending` names the stored decision, and `stored_row_changed` means that another write stored or removed the candidate meanwhile.
