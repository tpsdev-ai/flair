- **Agent exports normalize Ed25519 key files to base64 seeds, and imports validate exported and existing keys.**

  `flair export --include-key` skips an empty key file and decodes any non-empty Ed25519 key format accepted for signing (raw 32-byte seed, base64 seed, base64 PKCS8 DER, or PEM) into a base64-encoded 32-byte seed, refusing invalid key files. `flair import` normalizes existing key files in memory with the same decoder and rejects malformed exported keys before creating the keys directory or writing imported data.
