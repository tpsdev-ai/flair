- **An ordinary memory approved before v0.63.0 can be updated and archived with Flair's own tools.** ([#3584](https://github.com/tpsdev-ai/flair/issues/3584))
  A read shows the four approval fields of such a memory (`promotionStatus`, `promotedAt`,
  `promotedBy` and `promotionContentHash`) as null, and a write that sends all four back as
  read counts as not sending them. Unless an earlier check answers first, a change
  to these fields is refused with 403. The same holds for an approval given to an earlier text.
  Archiving and restoring keep the stored approval, and a new text drops it.

  > **Heads-up:** a `POST /Memory` or `PATCH /Memory/<id>` without credentials
  > is answered 401, also when it sends approval fields.
