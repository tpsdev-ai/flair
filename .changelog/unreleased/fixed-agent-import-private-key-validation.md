- **`flair export --include-key` normalizes Ed25519 private keys to base64-encoded 32-byte seeds.** ([#3345](https://github.com/tpsdev-ai/flair/pull/3345))
  It skips empty key files. `flair import` checks exported keys before creating the keys directory and validates existing private keys before use.
