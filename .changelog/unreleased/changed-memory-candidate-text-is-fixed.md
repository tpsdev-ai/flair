- **A `PUT` or `PATCH` of a stored memory candidate can change only its decision.** ([#3666](https://github.com/tpsdev-ai/flair/issues/3666))
  When a non-admin agent moves a candidate out of `pending` with one, that agent is
  stored as the reviewer, also when the request names `admin`, as earlier
  `flair rem reject` does when neither `--reviewer` nor `FLAIR_AGENT_ID` names one.
  The success line of `flair rem reject` no longer names a reviewer.

  > **Heads-up:** `/MemoryCandidate` has new refusals. A request that another check
  > refuses first gets that check's answer.
  >
  > - `409` `candidate_fixed`, for administrators too: a write that would change a field
  >   outside the decision, for example a `PUT` without the `claim`. To correct a
  >   pending candidate, reject it first and, only if that succeeds, `POST` a new one.
  >   A `DELETE` can erase a completed review without undoing a promotion.
  > - `404` `candidate_not_stored`: a `PUT` to an id without a candidate.
  > - `400` `candidate_id_not_accepted`: a `POST` with an id. The server chooses it.
  > - `400` `candidate_already_decided`: a `POST` with a decision.
  > - `403` `reviewer_not_caller`: a non-admin agent names a reviewer other than itself
  >   or `admin`.
