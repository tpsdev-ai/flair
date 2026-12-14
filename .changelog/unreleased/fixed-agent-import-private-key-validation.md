- **Agent exports normalize Ed25519 key files to base64 seeds, and imports validate exported and existing keys.**

  `flair export --include-key` decodes any Ed25519 key format accepted for signing (raw 32-byte seed, base64 seed, base64 PKCS8 DER, or PEM) into a base64-encoded 32-byte seed and refuses invalid key files. `flair import` normalizes existing key files with the same decoder and rejects malformed exported keys before writing or contacting the instance.
