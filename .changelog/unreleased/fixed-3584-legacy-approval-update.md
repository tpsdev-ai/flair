- **An ordinary memory approved before v0.63.0 can be updated and archived again with Flair's own tools.** ([#3584](https://github.com/tpsdev-ai/flair/issues/3584))
  They were refused with 403 `promotionStatus is set by the promotion workflow`. The same
  holds for an approval given to an earlier text. Archiving and restoring keep the stored
  approval, and a new text drops it. A read still shows such a memory as not approved.

  > **Heads-up:** a `POST /Memory` or `PATCH /Memory/<id>` without credentials
  > is answered 401, also when it sends approval fields.
