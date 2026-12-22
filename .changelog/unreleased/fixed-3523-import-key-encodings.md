- **`flair import` and a re-run of `flair init`, local or on a running remote instance, compare an existing agent's public key by its bytes.** ([#3523](https://github.com/tpsdev-ai/flair/issues/3523))
  An agent whose key is stored as hex, base64 or base64url is recognised when it
  is the key of the selected private key and the stored kind may act. Before,
  only the unpadded base64url text matched.
