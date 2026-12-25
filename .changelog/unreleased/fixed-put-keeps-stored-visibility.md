- **A memory `PUT` that names no `visibility` keeps the stored one, also when the memory supersedes another agent's.**
  Superseding another agent's memory needs a write grant. When a `PUT` of such an ordinary memory leaves `supersedes` and the visibility as stored, it does not write the superseded memory once that has a `validTo`, and the two may have different visibilities. ([#3598](https://github.com/tpsdev-ai/flair/pull/3598))

  > **Heads-up:** under a write grant, a `PUT` that changes `supersedes` and names no
  > `visibility` is refused with 403 `grant_cannot_change_visibility` when the memory that
  > `supersedes` names has another visibility than the stored one. Name the visibility of
  > that memory, or store a new memory without naming one.
