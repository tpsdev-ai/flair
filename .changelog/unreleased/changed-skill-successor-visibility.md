- **A skill version created under a new ID inherits its predecessor’s valid visibility unless the request specifies `private` or `shared`.** ([#3313](https://github.com/tpsdev-ai/flair/pull/3313))
  Without a valid value from either, the new row gets the default for its durability. A same-ID write that omits visibility preserves the stored value or its absence.
