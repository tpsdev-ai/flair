- **A `PUT` or `PATCH` of a memory candidate that is no longer pending is refused, and `flair rem reject` sends only its decision.** ([#3597](https://github.com/tpsdev-ai/flair/issues/3597))
  The `409` `candidate_not_pending` names the stored decision. `flair rem promote --to soul` also sends only its decision, and names the Soul entry it wrote when storing that decision fails.
