- **A memory `PUT` or `PATCH` whose body is not one JSON object is refused with 400 `body_must_be_object`, unless an earlier check refuses it first.** ([#3524](https://github.com/tpsdev-ai/flair/issues/3524), [#3301](https://github.com/tpsdev-ai/flair/pull/3301))
  It covers a list, a string, a number, a boolean and `null`, as for `POST`.

  > **Heads-up:** send one `PUT /Memory/<id>` for each memory. A list sent to `PUT /Memory/`,
  > with the trailing slash, is still accepted from an administrator, but can be stored only
  > in part ([#3570](https://github.com/tpsdev-ai/flair/issues/3570)).
