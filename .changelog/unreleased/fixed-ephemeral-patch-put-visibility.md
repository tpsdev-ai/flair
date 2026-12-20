- **Memory `PATCH` and `PUT` default ephemeral rows to private when neither the request nor the stored row specifies visibility.** ([#3295](https://github.com/tpsdev-ai/flair/pull/3295))
  A `PATCH` that creates a row stores its ID. The visibility backfill uses the primary key, including for rows without a stored `id` field.
